/**
 * The best-build runner: the measure on the sim, today's plan as a start, and the final verify. Every figure and
 * name here is made up.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const world = vi.hoisted(() => ({
    /** `(dto, seed) => {xp, profit, deaths, unpricedCost}` */
    figures: null,
    calls: [],
}));

vi.mock('./combat-sim-runner.js', () => ({ runSimulation: vi.fn() }));
vi.mock('./upgrade-advisor.js', () => ({
    applyCandidateToDTO: (dto, candidate) => {
        if (candidate.broken) throw new Error('does not fit');
        return { ...structuredClone(dto), ...candidate.set };
    },
    computeMetrics: (result) => result,
    confirmUpgradeBudgetPlan: vi.fn(),
    newlyEstimatedCosts: () => [],
}));
vi.mock('./verify-runner.js', () => ({
    classifyVerdict: ({ mean, se, seeds }) =>
        seeds >= 2 && mean > 0 && mean > 2.4 * se ? 'confirmed' : 'not-confirmed',
}));
vi.mock('./trigger-optimizer.js', () => ({
    concurrency: () => 2,
    createLimiter: (limit) => {
        let running = 0;
        const waiting = [];
        return async (task) => {
            if (running >= limit) await new Promise((resolve) => waiting.push(resolve));
            running++;
            try {
                return await task();
            } finally {
                running--;
                waiting.shift()?.();
            }
        };
    },
}));

const { createMeasure, bestSingleRow, todaysPlanStart, runBuildSearch, VERIFY_SEED_OFFSET } =
    await import('./build-search-runner.js');

const simulate = vi.fn(async (params, _progress, options) => {
    const dto = params.playerDTOs[0];
    world.calls.push({ id: dto.id, seed: params.seed, hours: params.hours, options });
    const read = world.figures(dto, params.seed);
    return {
        xpPerHour: read.xp ?? 0,
        profitPerHour: read.profit ?? 0,
        deathsPerHour: read.deaths ?? 0,
        unpricedCost: read.unpricedCost ?? [],
        costPerHour: read.running ?? 0,
        unpriced: read.unpriced ?? [],
    };
});

const base = { hrid: 'player1', id: 'worn' };
const build = (id) => ({ hrid: 'player1', id });
/** A move to another made-up build */
const to = (id) => ({
    name: id,
    key: id,
    apply: (dto) => {
        if (dto.id === id) return false;
        dto.id = id;
        return true;
    },
});
const table = (values) => {
    world.figures = (dto, seed) => {
        const entry = values[dto.id];
        if (!entry) throw new Error(`cannot simulate ${dto.id}`);
        // The same small luck for every build on one seed, so differences are exact
        const luck = (seed % 7) / 10;
        return { ...entry, xp: (entry.xp ?? 0) + luck, profit: (entry.profit ?? 0) + luck };
    };
};
const params = (over = {}) => ({
    base,
    gameData: {},
    playerDTOs: [base],
    zoneHrid: '/actions/combat/nowhere',
    difficultyTier: 0,
    costOf: () => 0,
    moves: [],
    simulate,
    ...over,
});
/** A core that answers with a given build */
const answering = (reached, stoppedBy = 'settled') =>
    vi.fn(async () => ({ build: structuredClone(reached), path: ['step'], stoppedBy, simHours: 10 }));

beforeEach(() => {
    world.calls = [];
    simulate.mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('createMeasure', () => {
    test('one worker, no preempting, the signal passed, and the build given left alone', async () => {
        table({ worn: { xp: 100 } });
        const controller = new AbortController();
        const given = { id: 'worn', hrid: 'other' };
        const { measure } = createMeasure(params({ signal: controller.signal }));
        await measure(given, 4, 7);
        expect(world.calls[0].options).toEqual({ workers: 1, preempt: false, signal: controller.signal });
        expect(simulate.mock.calls[0][0].playerDTOs[0].hrid).toBe('player1');
        expect(given).toEqual({ id: 'worn', hrid: 'other' });
    });

    test('on profit an unpriced running cost is no figure; on EXP it is', async () => {
        table({ worn: { xp: 10, profit: 10, unpricedCost: ['/items/mystery_coffee'] } });
        await expect(createMeasure(params({ objective: 'profit' })).measure(base, 4, 1)).rejects.toThrow(
            'mystery_coffee'
        );
        await expect(createMeasure(params()).measure(base, 4, 1)).resolves.toBeGreaterThan(0);
    });

    test('queued runs are dropped on abort, and a stop is not logged', async () => {
        table({ worn: { xp: 10 } });
        const controller = new AbortController();
        const { measure } = createMeasure(params({ signal: controller.signal }));
        const all = Promise.allSettled(Array.from({ length: 6 }, (_, i) => measure(base, 4, i)));
        controller.abort();
        const settled = await all;
        expect(simulate.mock.calls.length).toBeLessThanOrEqual(2);
        expect(settled.filter((s) => s.status === 'rejected').length).toBeGreaterThanOrEqual(4);
        expect(console.error).not.toHaveBeenCalled();
    });

    test('one failure is logged once however often it happens', async () => {
        table({});
        const { measure } = createMeasure(params());
        await Promise.allSettled([measure(base, 4, 1), measure(base, 4, 2), measure(base, 4, 3)]);
        expect(console.error).toHaveBeenCalledTimes(1);
    });
});

describe('bestSingleRow', () => {
    const row = (id, xp, cost, extra = {}) => ({
        candidate: { type: 'ability_swap', set: { id }, ...extra.candidate },
        cost,
        metrics: { xpPerHour: xp, profitPerHour: xp },
        ...extra.row,
    });
    const args = { base, baseline: { xpPerHour: 100, profitPerHour: 100 }, objective: 'xp', budget: 50 };

    test('the largest gain the budget allows; unpriced and combat level rows never', () => {
        const rows = [
            row('dear', 500, 60),
            row('unknown', 400, null),
            row('level', 300, 0, { candidate: { type: 'combat_level' } }),
            row('broken', 200, 0, { candidate: { broken: true } }),
            row('good', 150, 50),
            row('worse', 90, 0),
        ];
        expect(bestSingleRow({ ...args, rows }).build.id).toBe('good');
    });

    test('on profit a row with an unpriced running cost is left out', () => {
        const rows = [row('ceiling', 200, 0, { row: { costUnpriced: ['/items/x'] } })];
        expect(bestSingleRow({ ...args, rows, objective: 'profit' })).toBeNull();
        expect(bestSingleRow({ ...args, rows }).build.id).toBe('ceiling');
    });

    test('nothing gains, or nothing at all', () => {
        expect(bestSingleRow({ ...args, rows: [row('same', 100, 0)] })).toBeNull();
        expect(bestSingleRow({ ...args, rows: [] })).toBeNull();
    });
});

describe('todaysPlanStart', () => {
    const context = { baseline: { xpPerHour: 1 }, playerDTOs: [base], playerIndex: 0, gameData: {} };
    const picks = [{ candidate: { set: { a: 1 } } }, { candidate: { set: { b: 2 } } }];

    test('every pick applied, the planner asked on the objective, the basket confirmed', async () => {
        const planBudget = vi.fn(() => ({ picks }));
        const confirm = vi.fn(async () => ({ ok: true, totalCost: 7 }));
        const start = await todaysPlanStart({ rows: [], budget: 9, objective: 'xp', context, planBudget, confirm });
        expect(start).toEqual({ build: { ...base, a: 1, b: 2 }, cost: 7, picks });
        expect(planBudget).toHaveBeenCalledWith([], 9, { baseline: context.baseline, metricKey: 'xp' });
        expect(confirm).toHaveBeenCalledWith(picks, context);
    });

    test('an empty, a blocked and a refused plan give no build and say why', async () => {
        const run = (plan, confirmed) =>
            todaysPlanStart({
                rows: [],
                budget: 1,
                objective: 'xp',
                context,
                planBudget: () => plan,
                confirm: async () => confirmed,
            });
        expect((await run({ picks: [] })).reason).toBe('The plan is empty.');
        expect((await run({ picks: [], blocked: [{ reason: 'pinned twice' }] })).reason).toBe('pinned twice');
        const refused = await run({ picks }, { ok: false, reason: 'two hats' });
        expect(refused).toMatchObject({ build: null, reason: 'two hats' });
    });
});

describe('runBuildSearch', () => {
    test('a confirmed build is shown, and one that dies more is marked, not dropped', async () => {
        table({ worn: { xp: 100, deaths: 0.1 }, plan: { xp: 110 }, found: { xp: 130, deaths: 2 } });
        const run = await runBuildSearch(params({ plan: build('plan'), search: answering(build('found')) }));
        expect(run).toMatchObject({ ending: 'better', shown: 'search', diesMore: true });
        expect(run.build.id).toBe('found');
        expect(run.figures.worn.deaths).toBeCloseTo(0.1);
        expect(run.figures.plan.figure).toBeGreaterThan(run.figures.worn.figure);
        expect(run.figures.search.deaths).toBe(2);
        expect(run.verifyHours).toBe(3 * 8 * 50);
        expect(world.calls.every((c) => c.seed >= VERIFY_SEED_OFFSET && c.hours === 50)).toBe(true);
    });

    test('food and coffee an hour are the mean of the verify runs, with what has no price named', async () => {
        world.figures = (dto, seed) => ({
            xp: dto.id === 'found' ? 130 : 100,
            running: dto.id === 'found' ? 10 + (seed % 2) * 4 : 6,
            unpricedCost: dto.id === 'found' ? ['/items/mystery_coffee'] : [],
        });
        const run = await runBuildSearch(params({ search: answering(build('found')) }));
        expect(run.figures.worn).toMatchObject({ running: 6, runningUnpriced: [] });
        expect(run.figures.search).toMatchObject({ running: 12, runningUnpriced: ['/items/mystery_coffee'] });
    });

    test('not better than the plan: the plan is shown', async () => {
        table({ worn: { xp: 100 }, plan: { xp: 120 }, found: { xp: 115 } });
        const run = await runBuildSearch(params({ plan: build('plan'), search: answering(build('found')) }));
        expect(run).toMatchObject({ ending: 'plan', shown: 'plan' });
        expect(run.build.id).toBe('plan');
    });

    test('a plan passes on the core’s bound, not on one 95% test', async () => {
        // Eight paired gains averaging 4 with an error of 1.35: past 95%, short of the one in a thousand of a verdict
        const gains = [0, 10, 0, 8, 2, 9, 1, 2];
        world.figures = (dto, seed) => ({ xp: dto.id === 'plan' ? 100 + gains[seed % 8] : 100 });
        const close = await runBuildSearch(params({ plan: build('plan'), search: answering(base) }));
        expect(close).toMatchObject({ ending: 'worn', shown: 'worn' });
        world.figures = (dto, seed) => (dto.id === 'plan' ? { xp: 104 + gains[seed % 8] / 10 } : { xp: 100 });
        const clear = await runBuildSearch(params({ plan: build('plan'), search: answering(base) }));
        expect(clear).toMatchObject({ ending: 'plan', shown: 'plan' });
    });

    test('the search reaching the plan is the plan, not something better', async () => {
        table({ worn: { xp: 100 }, plan: { xp: 120 } });
        const run = await runBuildSearch(params({ plan: build('plan'), search: answering(build('plan')) }));
        expect(run).toMatchObject({ ending: 'plan', shown: 'plan' });
        expect(run.figures.search.figure).toBe(run.figures.plan.figure);
    });

    test('nothing better than what is worn, with a plan that lowers the figure', async () => {
        table({ worn: { xp: 100 }, plan: { xp: 90 }, found: { xp: 100 } });
        const run = await runBuildSearch(params({ plan: build('plan'), search: answering(build('found')) }));
        expect(run).toMatchObject({ ending: 'worn', shown: 'worn', diesMore: false });
        expect(run.build).toEqual(base);
        expect(run.candidate.id).toBe('found');
    });

    test('a zero-gain noisy build is never shown', async () => {
        world.figures = (dto, seed) => ({ xp: 100 + (dto.id === 'found' ? ((seed % 2) * 2 - 1) * 3 : 0) });
        const run = await runBuildSearch(params({ search: answering(build('found')) }));
        expect(run.shown).toBe('worn');
    });

    test('no moves and no plan', async () => {
        table({ worn: { xp: 100 } });
        const run = await runBuildSearch(params());
        expect(run).toMatchObject({ ending: 'no-moves', shown: 'worn', candidate: null });
    });

    test('the real core finds a better move end to end', async () => {
        table({ worn: { xp: 100 }, good: { xp: 140 } });
        const run = await runBuildSearch(params({ moves: [to('good')], limits: { hours: 3000 } }));
        expect(run).toMatchObject({ ending: 'better', shown: 'search', path: ['good'] });
        expect(run.simHours).toBeLessThanOrEqual(3000);
    });

    test('stopped before it began, and stopped during the search', async () => {
        table({ worn: { xp: 100 }, found: { xp: 200 } });
        const early = new AbortController();
        early.abort();
        expect(await runBuildSearch(params({ signal: early.signal }))).toMatchObject({ ending: 'stopped' });
        expect(simulate).not.toHaveBeenCalled();

        const controller = new AbortController();
        const search = vi.fn(async () => {
            controller.abort();
            return { build: build('found'), path: ['step'], stoppedBy: 'stopped', simHours: 1 };
        });
        const run = await runBuildSearch(params({ signal: controller.signal, search }));
        // An unverified build is offered as a candidate, never as the answer
        expect(run).toMatchObject({ ending: 'stopped', shown: 'worn' });
        expect(run.build).toEqual(base);
        expect(run.candidate.id).toBe('found');
    });

    test('stopped during the verify: nothing is shown as better', async () => {
        const controller = new AbortController();
        world.figures = (dto) => {
            controller.abort();
            return { xp: dto.id === 'found' ? 200 : 100 };
        };
        const run = await runBuildSearch(params({ signal: controller.signal, search: answering(build('found')) }));
        expect(run).toMatchObject({ ending: 'stopped', shown: 'worn' });
        expect(run.figures.search).toBeNull();
        expect(run.candidate.id).toBe('found');
    });

    test('a worn build that cannot be simulated', async () => {
        table({});
        expect(await runBuildSearch(params({ search: answering(base, 'unmeasured') }))).toMatchObject({
            ending: 'unmeasured',
        });
        expect((await runBuildSearch(params({ objective: 'profit' }))).ending).toBe('unmeasured');
    });

    test('profit with the worn running cost unpriced is not ranked, and nothing is searched', async () => {
        table({ worn: { profit: 5, unpricedCost: ['/items/mystery_coffee'] } });
        const search = answering(base);
        const run = await runBuildSearch(params({ objective: 'profit', search }));
        expect(run).toMatchObject({
            ending: 'unpriced-cost',
            shown: 'worn',
            unpricedCosts: ['/items/mystery_coffee'],
        });
        expect(search).not.toHaveBeenCalled();
    });

    test('profit: a found build with an unpriced running cost is never shown', async () => {
        table({ worn: { profit: 5 }, found: { profit: 500, unpricedCost: ['/items/mystery_coffee'] } });
        const run = await runBuildSearch(params({ objective: 'profit', search: answering(build('found')) }));
        expect(run).toMatchObject({ ending: 'worn', shown: 'worn' });
        expect(run.figures.search).toBeNull();
    });

    test('a plan the ledger cannot price is flagged and still verified against', async () => {
        table({ worn: { xp: 100 }, plan: { xp: 150 }, found: { xp: 140 } });
        const costOf = (dto) => (dto.id === 'plan' ? Infinity : 0);
        const run = await runBuildSearch(params({ plan: build('plan'), costOf, search: answering(build('found')) }));
        expect(run).toMatchObject({ planUnaffordable: true, shown: 'plan' });
        expect(run.figures.plan.cost).toBeNull();
    });

    test('the size sets the search hours', async () => {
        table({ worn: { xp: 1 } });
        for (const [size, hours] of [
            ['quick', 3000],
            ['standard', 6000],
            ['thorough', 12000],
            ['nonsense', 6000],
        ]) {
            const search = answering(base);
            await runBuildSearch(params({ size, search }));
            expect(search.mock.calls[0][0].limits.hours).toBe(hours);
        }
    });
});

describe('the changes tried after the search', () => {
    const extra = [to('talisman')];
    const settled = () => answering(build('found'));

    test('one confirmed over the answer replaces it, on the same verify seeds', async () => {
        table({ worn: { xp: 100 }, found: { xp: 200 }, talisman: { xp: 300 } });
        const run = await runBuildSearch(params({ extraMoves: extra, search: settled() }));
        expect(run).toMatchObject({ ending: 'better', shown: 'search', path: ['step', 'talisman'] });
        expect(run.build.id).toBe('talisman');
        expect(run.figures.search.figure).toBeCloseTo(300, 0);
        expect(run.extras).toEqual({ leftOut: 0, stopped: false, untried: '' });
        const seeds = (id) => world.calls.filter((c) => c.id === id && c.hours === 50).map((c) => c.seed);
        expect(seeds('talisman')).toEqual(seeds('found'));
        // Its own search hours, apart from the verify's
        expect(run.simHours).toBeGreaterThan(10);
        expect(run.simHours).toBeLessThanOrEqual(10 + 450);
    });

    test('one the verify does not confirm leaves the answer exactly as it was', async () => {
        // Better on the search's seeds, not on the verify's
        world.figures = (dto, seed) => {
            const verify = seed > 1_000_000 && seed < 2_000_000;
            const xp = { worn: 100, found: 200, talisman: verify ? 200 : 300 }[dto.id];
            return { xp: xp + (seed % 7) / 10 };
        };
        const alone = await runBuildSearch(params({ search: settled() }));
        const run = await runBuildSearch(params({ extraMoves: extra, search: settled() }));
        const rest = ({ extras: _extras, simHours: _sim, verifyHours: _verify, ...answer }) => answer;
        expect(rest(run)).toEqual(rest(alone));
        expect(run.verifyHours).toBe(alone.verifyHours + 400);
    });

    test('a stop during them keeps the answer', async () => {
        const controller = new AbortController();
        world.figures = (dto, seed) => {
            if (dto.id === 'talisman') controller.abort();
            return { xp: (dto.id === 'found' ? 200 : 100) + (seed % 7) / 10 };
        };
        const run = await runBuildSearch(params({ signal: controller.signal, extraMoves: extra, search: settled() }));
        expect(run).toMatchObject({ ending: 'better', shown: 'search', extras: { stopped: true } });
        expect(run.build.id).toBe('found');
    });

    test.each([
        ['their search', { extraSearch: vi.fn(async () => Promise.reject(new Error('made up'))) }],
        ['their check', { extraSearch: vi.fn(async () => ({ path: ['talisman'], build: null, simHours: 0 })) }],
    ])('an error in %s keeps the answer', async (_what, broken) => {
        table({ worn: { xp: 100 }, found: { xp: 200 } });
        const alone = await runBuildSearch(params({ search: settled() }));
        const run = await runBuildSearch(
            params({ search: settled(), extraMoves: extra, ...broken, onProgress: () => {} })
        );
        expect(run.build).toEqual(alone.build);
        expect(run).toMatchObject({ ending: 'better', figures: alone.figures });
    });

    test('a guess that throws does not stop them', async () => {
        table({ worn: { xp: 100 }, found: { xp: 200 }, talisman: { xp: 300 } });
        const guess = () => {
            throw new Error('made up');
        };
        const run = await runBuildSearch(params({ extraMoves: extra, search: settled(), guess }));
        expect(run.build.id).toBe('talisman');
    });

    test.each([
        ['cost', { extraCostOf: () => Infinity }],
        ['sims', {}],
    ])('says why not one was simulated: %s', async (why, over) => {
        table({ worn: { xp: 100 }, found: { xp: 200 } });
        const run = await runBuildSearch(params({ extraMoves: extra, search: settled(), ...over }));
        expect(run.extras.untried).toBe(why);
        expect(run.build.id).toBe('found');
    });

    test('with none nothing more is simulated', async () => {
        table({ worn: { xp: 100 }, found: { xp: 200 } });
        const onProgress = vi.fn();
        const extraSearch = vi.fn();
        const run = await runBuildSearch(params({ search: settled(), extraMoves: [], extraSearch, onProgress }));
        expect(extraSearch).not.toHaveBeenCalled();
        expect(onProgress.mock.calls.map(([at]) => at.stage)).toEqual(['search', 'verify']);
        expect(run.extras).toBeNull();
    });
});

describe('where a found talisman is said to go', () => {
    const BELT = '/equipment_types/belt';
    const gameData = {
        itemDetailMap: { '/items/made_up_belt': { equipmentDetail: { combatStats: { talismanSlots: 3 } } } },
    };
    const slotted = (slotIndex, name) => ({ slotIndex, modifiers: [{ hrid: name, grade: 1 }] });
    const wearing = (id, ...talismans) => ({
        ...build(id),
        equipment: { [BELT]: { hrid: '/items/made_up_belt' } },
        talismans,
    });
    const at = (dto) => dto.talismans.map((t) => `${t.slotIndex}:${t.modifiers[0].hrid}`).join(' ');

    test.each([
        ['nothing worn, the find in slot 3', [], [slotted(3, 'new')], '1:new'],
        ['finds in slots 1 and 3', [], [slotted(1, 'new'), slotted(3, 'other')], '1:new 2:other'],
        ['slot 1 worn, the find in slot 3', [slotted(1, 'own')], [slotted(1, 'own'), slotted(3, 'new')], '1:own 2:new'],
        ['the own one stays in slot 2', [slotted(2, 'own')], [slotted(2, 'own'), slotted(3, 'new')], '1:new 2:own'],
        ['one put in place of another stays', [slotted(2, 'own')], [slotted(2, 'new')], '2:new'],
    ])('%s', async (_what, worn, found, expected) => {
        table({ worn: { xp: 100 }, more: { xp: 300 } });
        const extraSearch = vi.fn(async () => ({
            build: wearing('more', ...found),
            path: ['talisman'],
            leftOut: 0,
            simHours: 0,
        }));
        const run = await runBuildSearch(
            params({ base: wearing('worn', ...worn), gameData, extraMoves: [to('more')], extraSearch })
        );
        expect(run.shown).toBe('search');
        expect(at(run.build)).toBe(expected);
        expect(run.candidate).toEqual(run.build);
    });
});
