import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const game = vi.hoisted(() => ({
    gameData: null,
    inventory: [],
    actions: [],
    efficiency: null,
    skills: [],
    listings: [],
    prices: {},
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: {},
        getInitClientData: () => game.gameData,
        getInventory: () => game.inventory,
        getCurrentActions: () => game.actions,
        getActionDetails: (hrid) => game.gameData.actionDetailMap[hrid],
        getItemDetails: (hrid) => game.gameData.itemDetailMap[hrid],
        getMarketListings: () => game.listings,
        getHouseRoomLevel: () => 0,
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getSkills: () => game.skills,
        getCurrentCharacterId: () => 'c1',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    // A price written `~5` is an estimate
    getItemPriceInfo: (hrid) => {
        const price = game.prices[hrid.slice(7)] ?? null;
        const estimated = typeof price === 'string';
        return { price: estimated ? Number(price.slice(1)) : price, source: 'book', estimated };
    },
}));
vi.mock('../../utils/efficiency.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getActionEfficiencyContext: () => game.efficiency,
}));

const { buildCraftPlan, defaultShrinePays, readCraftPlanState } = await import('./craft-plan.js');
const { billLines, buyTotal, cheapestSwitches, judgePlan } = await import('./craft-plan-buying.js');
const { gatherCount, gatherSteps, gatherYield } = await import('./craft-planner-gather.js');
const { default: config } = await import('../../core/config.js');
const { default: storage } = await import('../../core/storage.js');
const { addTarget, lowerStart, markDone, mergeCraftTargets, shownTargets } = await import('./craft-targets-store.js');
const { reserve, _resetReservations } = await import('../../utils/inventory-reservations.js');

const item = (name) => `/items/${name}`;
const craft = (type, output, inputs, extra = {}) => ({
    type: `/action_types/${type}`,
    levelRequirement: { skillHrid: `/skills/${type}`, level: 1 },
    inputItems: Object.entries(inputs).map(([name, count]) => ({ itemHrid: item(name), count })),
    outputItems: [{ itemHrid: item(output), count: 1 }],
    upgradeItemHrid: '',
    ...extra,
});
const gather = (type, name, level) => ({
    type: `/action_types/${type}`,
    levelRequirement: { skillHrid: `/skills/${type}`, level },
    baseTimeCost: 6e9,
    dropTable: [{ itemHrid: item(name), dropRate: 1, minCount: 1, maxCount: 3 }],
});

const GAME = {
    itemDetailMap: Object.fromEntries(
        ['coin', 'log', 'lumber', 'milk', 'cheese', 'bench', 'vise', 'torch', 'gem'].map((name) => [
            item(name),
            { name },
        ])
    ),
    actionDetailMap: {
        '/actions/woodcutting/tree': gather('woodcutting', 'log', 1),
        '/actions/milking/cow': gather('milking', 'milk', 50),
        '/actions/crafting/lumber': craft('crafting', 'lumber', { log: 2 }),
        '/actions/crafting/bench': craft('crafting', 'bench', { lumber: 4 }),
        '/actions/crafting/vise': craft('crafting', 'vise', { lumber: 1 }, { upgradeItemHrid: item('bench') }),
        '/actions/crafting/torch': craft(
            'crafting',
            'torch',
            { log: 1 },
            { outputItems: [{ itemHrid: item('torch'), count: 10 }] }
        ),
        '/actions/cheesesmithing/cheese': craft('cheesesmithing', 'cheese', { milk: 2 }),
    },
    houseRoomDetailMap: {
        '/house_rooms/shed': {
            upgradeCostsMap: {
                1: [
                    { itemHrid: item('coin'), count: 100 },
                    { itemHrid: item('lumber'), count: 10 },
                ],
                2: [
                    { itemHrid: item('coin'), count: 50 },
                    { itemHrid: item('lumber'), count: 5 },
                ],
            },
        },
    },
    shopItemDetailMap: {},
    openableLootDropMap: {},
    combatMonsterDetailMap: {},
};

/** A state by hand: what the reader would answer for a character with these holdings */
function stateOf({ bag = {}, coming = {}, use = {}, blocked = [], artisan = 0, rate } = {}) {
    const map = (object) => new Map(Object.entries(object).map(([name, count]) => [item(name), count]));
    return {
        gameData: GAME,
        bag: map(bag),
        use: map(use),
        coming: map(coming),
        endless: [],
        endlessInputs: new Set(),
        houseLevel: () => 0,
        eligibility: (action) => ({
            status: blocked.includes(action.type.split('/').pop()) ? 'blocked' : 'available',
        }),
        artisanBonus: () => artisan,
        gatherRate: () => rate || { gathered: 3600, processed: 0, ratio: 0, processedItemHrid: null },
    };
}

const more = (name, count) => ({ type: 'item', itemHrid: item(name), count });
const shed = { type: 'house', roomHrid: '/house_rooms/shed', targetLevel: 1 };

/** `name: short` for every gather and other row, and `name crafts/startable/queueable` for every step */
const summary = (plan) => ({
    short: Object.fromEntries([...plan.gather, ...plan.other].map((row) => [row.itemHrid.slice(7), row.short])),
    steps: plan.steps.map((step) => `${step.itemHrid.slice(7)} ${step.crafts}/${step.startable}/${step.queueable}`),
});

describe('buildCraftPlan', () => {
    it.each([
        // bench 2 = 8 lumber, the shed 10 lumber: 18 crafts of 2 logs
        [
            'a part shared by two targets',
            [more('bench', 2), shed],
            {},
            { log: 36, coin: 100 },
            ['lumber 18/0/0', 'bench 2/0/0'],
        ],
        // 12 lumber held: the bench takes 8 first, the shed gets 4 and crafts 6
        [
            'stock used once, top first',
            [more('bench', 2), shed],
            { bag: { lumber: 12, log: 5 } },
            { log: 7, coin: 100 },
            ['lumber 6/2/2', 'bench 2/2/2'],
        ],
        [
            '"more" ignores held copies, a stack of three',
            [more('lumber', 3)],
            { bag: { lumber: 9, log: 6 } },
            { log: 0 },
            ['lumber 3/3/3'],
        ],
        // The queue makes 5 lumber out of 10 of the 12 logs: 3 more are needed, 1 log short of 2 x 1.5
        [
            'a queued craft counts, both ways',
            [more('lumber', 8)],
            { bag: { log: 12 }, use: { log: 10 }, coming: { lumber: 5 } },
            { log: 4 },
            ['lumber 3/1/1'],
        ],
        // 2 x 0.9 = 1.8, rounded up each craft: 2 a craft
        ['Artisan worst case', [more('lumber', 10)], { artisan: 0.1 }, { log: 20 }, ['lumber 10/0/0']],
        // 4 x 0.7 = 2.8 -> 3 lumber; 2 x 0.7 = 1.4 -> 2 logs
        ['Artisan down a chain', [more('bench', 1)], { artisan: 0.3 }, { log: 6 }, ['lumber 3/0/0', 'bench 1/0/0']],
        ['nothing asked', [more('bench', 0)], {}, {}, []],
        ['no known source', [more('gem', 2)], { bag: { gem: 5 } }, { gem: 2 }, []],
        // One craft of 10 torches: 3 for the top target, 4 of the 7 left over go to the next
        [
            'the rest of a whole craft serves the next target',
            [more('torch', 3), { type: 'shrine', needs: [{ itemHrid: item('torch'), count: 4 }] }],
            {},
            { log: 1 },
            ['torch 1/0/0'],
        ],
        // levels 1 and 2: 15 lumber, 150 coins
        ['two house levels are summed', [{ ...shed, targetLevel: 2 }], {}, { log: 30, coin: 150 }, ['lumber 15/0/0']],
        // The second shed target asks only for level 2 on top of the first
        [
            'two targets of one room do not ask twice',
            [shed, { ...shed, targetLevel: 2 }],
            {},
            { log: 30, coin: 150 },
            ['lumber 15/0/0'],
        ],
        // 3 vises on a held bench and 2 new ones: all 11 lumber and the benches queue ahead, one vise can
        [
            'an upgrade item must be held to queue',
            [more('vise', 3)],
            { bag: { bench: 1, log: 22 } },
            { log: 0 },
            ['lumber 11/11/11', 'bench 2/0/2', 'vise 3/0/1'],
        ],
    ])('%s', (_name, targets, holdings, short, steps) => {
        const plan = buildCraftPlan(targets, stateOf(holdings));

        expect(summary(plan)).toEqual({ short, steps });
    });

    // The shed asks 10 lumber, a bench is 4 of it
    it.each([
        ['a house cost held in full', shed, { bag: { lumber: 10 } }, { have: 10, coming: 0 }],
        ['a house cost wholly queued', shed, { coming: { lumber: 10 } }, { have: 0, coming: 10 }],
        ["an item's own part held", more('bench', 1), { bag: { lumber: 9 } }, { have: 4, coming: 0 }],
    ])('lists %s', (_name, target, holdings, expected) => {
        const plan = buildCraftPlan([target], stateOf(holdings));

        expect(plan.other.find((row) => row.itemHrid === item('lumber'))).toMatchObject({ ...expected, short: 0 });
    });

    it.each([
        ['a house cost partly queued', shed, { coming: { lumber: 6 } }, 6],
        ['an item target partly queued', more('lumber', 10), { coming: { lumber: 3 } }, 3],
    ])('says what is queued on the craft step for %s', (_name, target, holdings, coming) => {
        const plan = buildCraftPlan([target], stateOf({ ...holdings, bag: { log: 40 } }));

        expect(plan.steps[0]).toMatchObject({ itemHrid: item('lumber'), crafts: 10 - coming, coming, collect: 0 });
        expect(plan.other.map((row) => row.itemHrid)).not.toContain(item('lumber'));
    });

    it('says the level or source it lacks, and what it cannot read', () => {
        const plan = buildCraftPlan(
            [more('cheese', 2), more('gem', 1), more('nothing', 1), { ...shed, targetLevel: 3 }],
            stateOf({ blocked: ['milking', 'cheesesmithing'] })
        );

        expect(plan.steps[0]).toMatchObject({ level: { skillHrid: '/skills/cheesesmithing', level: 1 }, startable: 0 });
        expect(plan.gather[0]).toMatchObject({ level: { skillHrid: '/skills/milking', level: 50 }, seconds: null });
        expect(plan.other[0]).toMatchObject({ itemHrid: item('gem'), sources: [], sourceUnknown: true });
        expect(plan.unknown.map((entry) => entry.index)).toEqual([2, 3]);
        expect(buildCraftPlan([shed], null)).toMatchObject({ ready: false, gather: [] });
    });

    it('names where an item comes from when nothing makes or gathers it', () => {
        // Rows as the game data has them (the monster drop's item renamed to one of these)
        const gameData = {
            ...GAME,
            shopItemDetailMap: {
                '/shop_items/acrobats_ribbon': {
                    itemHrid: item('gem'),
                    costs: [{ itemHrid: item('sinister_token'), count: 2000 }],
                },
            },
            taskShopItemDetailMap: {
                '/task_shop_items/large_artisans_crate': {
                    itemHrid: item('gem'),
                    cost: { itemHrid: item('task_token'), count: 30 },
                },
            },
            openableLootDropMap: {
                [item('small_artisans_crate')]: [{ itemHrid: item('gem'), dropRate: 0.1, minCount: 1, maxCount: 2 }],
            },
            combatMonsterDetailMap: {
                '/monsters/fly': { dropTable: [{ itemHrid: item('gem'), dropRate: 0.8, minCount: 8, maxCount: 40 }] },
            },
            actionDetailMap: {
                ...GAME.actionDetailMap,
                '/actions/combat/fly': {
                    type: '/action_types/combat',
                    maxDifficulty: 5,
                    combatZoneInfo: {
                        isDungeon: false,
                        fightInfo: { randomSpawnInfo: { spawns: [{ combatMonsterHrid: '/monsters/fly' }] } },
                    },
                },
            },
        };

        const plan = buildCraftPlan([more('gem', 1)], { ...stateOf(), gameData });

        expect(plan.other[0].sources.map((source) => source.type)).toEqual([
            'tokenShop',
            'taskShop',
            'chest',
            'combat',
        ]);
    });

    it('times raw items by what Processing leaves, unless they are wanted for the processed item', () => {
        // 1000 milk an hour, 100 cheese of it: 800 kept. A cheese dropped also saves its craft's 2 milk
        const rate = { gathered: 1000, processed: 100, ratio: 2, processedItemHrid: item('cheese') };

        const raw = buildCraftPlan([more('milk', 800)], stateOf({ rate }));
        const forCheese = buildCraftPlan([more('cheese', 500)], stateOf({ rate }));

        expect(raw.gather[0].seconds).toBe(3600);
        expect(forCheese.gather[0]).toMatchObject({ need: 1000, unitsPerHour: 800, seconds: 3600 });
        // Held milk covers the cheese, so none of what is still short is saved by a dropped cheese
        const held = stateOf({ bag: { milk: 200 }, rate });
        const covered = buildCraftPlan([more('cheese', 100), more('milk', 800)], held);
        expect(covered.gather[0]).toMatchObject({ need: 1000, seconds: 3600 });
    });
});

const extra = (name, count, fields = {}) => ({ ...more(name, count), mode: 'more', start: 0, madeAt: 50, ...fields });
const have = (name, count) => ({ ...more(name, count), mode: 'have', madeAt: 50 });
const ten = (fields) => extra('gem', 10, { start: 5, ...fields });
const finished = ten({ doneAt: 100, reached: 15 });

it.each([
    // [case, targets, bag, coming, done, count that met each "more", gems or lumber short]
    ['one copy does not serve two "more"', [ten(), ten()], { gem: 15 }, {}, [true, false], [15], { gem: 10 }],
    ['the second needs its own', [ten(), ten()], { gem: 25 }, {}, [true, true], [15, 25], {}],
    [
        'a "more" leaves "have" what it has not made',
        [ten(), have('gem', 5)],
        { gem: 5 },
        {},
        [false, true],
        [],
        { gem: 10 },
    ],
    ['the same the other way round', [have('gem', 5), ten()], { gem: 5 }, {}, [true, false], [], { gem: 10 }],
    ['"have" counts the copies held before', [ten(), have('gem', 5)], { gem: 15 }, {}, [true, true], [15], {}],
    [
        'but not the new ones of a "more" above',
        [ten(), have('gem', 10)],
        { gem: 15 },
        {},
        [true, false],
        [15],
        { gem: 5 },
    ],
    ['"have" opens again below its count', [have('gem', 10)], { gem: 7 }, {}, [false], [], { gem: 3 }],
    ['a saved done one stays done', [finished], {}, {}, [true], [], {}],
    ['queued copies are coming, not done', [extra('gem', 3)], {}, { gem: 3 }, [false], [], { gem: 0 }],
    [
        'a part of a target above is not counted',
        [shed, extra('lumber', 10)],
        { lumber: 10, coin: 100 },
        {},
        [false, false],
        [],
        { log: 20, coin: 0, lumber: undefined },
    ],
    ['copies over it are', [shed, extra('lumber', 10)], { lumber: 20, coin: 100 }, {}, [false, true], [20], {}],
])('item targets: %s', (_case, targets, bag, coming, done, reached, short) => {
    const plan = buildCraftPlan(targets, stateOf({ bag, coming }));

    expect(plan.targets.map((entry) => entry.done)).toEqual(done);
    expect(plan.targets.flatMap((entry) => entry.reached ?? [])).toEqual(reached);
    for (const [name, units] of Object.entries(short)) expect(summary(plan).short[name]).toBe(units);
});

// Real recipes, copied from the test server's initClientData
const REAL = [
    ['cheesesmithing', 'cheese', { milk: 2 }],
    ['cheesesmithing', 'verdant_cheese', { verdant_milk: 2 }],
    ['cheesesmithing', 'cheese_brush', { cheese: 12, log: 8 }],
    ['cheesesmithing', 'verdant_brush', { verdant_cheese: 18, birch_log: 12 }, 'cheese_brush'],
    ['crafting', 'lumber', { log: 2 }],
    ['crafting', 'wooden_bow', { lumber: 24 }],
    ['crafting', 'wooden_crossbow', { lumber: 18 }],
    ['crafting', 'wooden_shield', { lumber: 12 }],
    ['crafting', 'birch_lumber', { birch_log: 2 }],
    ['crafting', 'birch_bow', { birch_lumber: 36 }, 'wooden_bow'],
    ['tailoring', 'cotton_fabric', { cotton: 2 }],
    ['tailoring', 'cotton_hat', { cotton_fabric: 10 }],
];
const RAW = [
    ['milking', 'milk'],
    ['milking', 'verdant_milk'],
    ['woodcutting', 'log'],
    ['woodcutting', 'birch_log'],
    ['foraging', 'cotton'],
];
const NAMES = [...REAL.map(([, name]) => name), ...RAW.map(([, name]) => name)];
const REAL_GAME = {
    ...GAME,
    itemDetailMap: Object.fromEntries(NAMES.map((name) => [item(name), { name }])),
    actionDetailMap: Object.fromEntries([
        ...REAL.map(([type, name, inputs, upgrade]) => [
            `/actions/${type}/${name}`,
            craft(type, name, inputs, upgrade ? { upgradeItemHrid: item(upgrade) } : {}),
        ]),
        ...RAW.map(([type, name]) => [`/actions/${type}/${name}`, gather(type, name, 1)]),
    ]),
};

it('plans followed to their end finish every target and make nothing extra', () => {
    let seed = 1;
    const random = (below) => {
        seed = (seed * 16807) % 2147483647;
        return seed % below;
    };
    const failures = [];

    for (let run = 0; run < 300; run++) {
        const bag = new Map(NAMES.map((name) => [item(name), random(4) ? 0 : random(40)]));
        const record = mergeCraftTargets(null, null);
        const asked = new Map();
        for (let i = 0, count = 1 + random(4); i < count; i++) {
            const itemHrid = item(NAMES[random(NAMES.length)]);
            const wanted = 1 + random(12);
            const mode = random(2) ? 'more' : 'have';
            const fields = { type: 'item', itemHrid, count: wanted, mode, id: `t${i}`, addedAt: 1, madeAt: 1 };
            addTarget(mode === 'more' ? { ...fields, start: bag.get(itemHrid) } : fields)(record);
            asked.set(itemHrid, (asked.get(itemHrid) || 0) + wanted);
        }
        const state = () => ({ ...stateOf(), gameData: REAL_GAME, bag: new Map(bag) });
        /** Plan, then save what the plan found, as the open window does */
        const look = () => {
            const list = shownTargets(record);
            const plan = buildCraftPlan(list, state());
            for (const entry of plan.targets) {
                if (entry.reached !== undefined) markDone(list[entry.index].id, entry.reached)(record);
                else if (entry.lower !== undefined)
                    lowerStart(list[entry.index].id, entry.lower, list[entry.index].startAt)(record);
            }
            return plan;
        };
        const add = (itemHrid, units) => bag.set(itemHrid, bag.get(itemHrid) + units);

        const script = look();
        for (const row of script.gather) add(row.itemHrid, row.short);
        look();
        for (const step of script.steps) {
            const action = REAL_GAME.actionDetailMap[step.actionHrid];
            const parts = action.inputItems.map((input) => [input.itemHrid, input.count * step.crafts]);
            if (action.upgradeItemHrid) parts.push([action.upgradeItemHrid, step.crafts]);
            for (const [itemHrid, units] of parts) {
                add(itemHrid, -units);
                asked.set(itemHrid, (asked.get(itemHrid) || 0) + units);
            }
            add(step.itemHrid, step.output);
            look();
        }

        const last = look();
        const where = `run ${run}`;
        if (!last.targets.every((entry) => entry.done)) failures.push(`${where}: a target is not done`);
        if ([...bag.values()].some((units) => units < 0)) failures.push(`${where}: the plan ran out of parts`);
        for (const row of [
            ...script.gather.map((r) => [r.itemHrid, r.short]),
            ...script.steps.map((r) => [r.itemHrid, r.output]),
        ]) {
            if (row[1] > (asked.get(row[0]) || 0)) failures.push(`${where}: ${row[0]} ${row[1]} made, more than asked`);
        }
    }

    expect(failures.slice(0, 5)).toEqual([]);
});

it('offers no craft the stock a target above takes for itself', () => {
    const plan = buildCraftPlan([shed, more('bench', 1)], stateOf({ bag: { lumber: 10, coin: 100 } }));

    expect(summary(plan).steps).toEqual(['lumber 4/0/0', 'bench 1/0/0']);
});

it('tells bought units to collect from queued ones', () => {
    const state = { ...stateOf({ coming: { log: 7 } }), bought: new Map([[item('log'), 5]]) };

    const plan = buildCraftPlan([more('lumber', 10)], state);

    expect(plan.gather[0]).toMatchObject({ coming: 7, collect: 5 });
});

it('shows unreadable figures as unknown', () => {
    const state = { ...stateOf(), artisanBonus: () => null, gatherRate: () => null };

    const plan = buildCraftPlan([more('lumber', 1)], state);

    expect(plan.steps[0]).toMatchObject({ artisanUnknown: true, crafts: 1 });
    expect(plan.gather[0]).toMatchObject({ rateUnknown: true, unitsPerHour: null, seconds: null });
});

describe('time left and paused targets', () => {
    const timed = (holdings, extra = {}) => ({ ...stateOf(holdings), craftSeconds: () => 10.4, ...extra });
    // A log or lumber short takes a second (3,600 an hour); a craft 10.4 seconds
    it.each([
        ['gather and craft apart, unrounded', [more('bench', 1)], timed(), 8, 52, [], false],
        ['stacks of three crafts', [more('lumber', 3)], timed(), 6, 31.2, [], false],
        ['queued work is not timed again', [more('lumber', 8)], timed({ coming: { lumber: 5 } }), 6, 31.2, [], true],
        ['nothing left', [more('bench', 0)], timed(), null, null, [], false],
        ['no known source is named', [more('gem', 2)], timed(), null, null, ['gem'], false],
        [
            'a craft level too low is named',
            [more('lumber', 1)],
            timed({ blocked: ['crafting'] }),
            2,
            null,
            ['lumber'],
            false,
        ],
        [
            'a craft with no time is named',
            [more('lumber', 1)],
            timed({}, { craftSeconds: () => null }),
            2,
            null,
            ['lumber'],
            false,
        ],
        [
            'a level that cannot be told is named',
            [more('lumber', 1)],
            timed({}, { eligibility: () => ({ status: 'unknown' }) }),
            null,
            null,
            ['log', 'lumber'],
            false,
        ],
    ])('%s', (_name, targets, state, gather, craftTime, uncounted, queued) => {
        const { time } = buildCraftPlan(targets, state);

        expect(time.gather).toEqual(gather);
        if (craftTime === null) expect(time.craft).toBeNull();
        else expect(time.craft).toBeCloseTo(craftTime);
        expect(time.uncounted).toEqual(uncounted.map(item));
        expect(time.queued).toBe(queued);
    });

    it('counts nothing for a paused target, and still sees its owned count fall', () => {
        const paused = { ...more('lumber', 3), mode: 'more', start: 9, pause: { on: true, at: 1 } };
        const plan = buildCraftPlan([paused, shed], timed({ bag: { lumber: 4 } }));

        expect(plan.targets[0]).toEqual({ index: 0, paused: true, done: false, covered: false, lower: 4 });
        // The shed takes the 4 held, which the paused target speaks for none of
        expect(summary(plan)).toEqual(summary(buildCraftPlan([shed], timed({ bag: { lumber: 4 } }))));
    });
});

describe('buy or make', () => {
    const tradable = structuredClone(GAME);
    for (const [hrid, detail] of Object.entries(tradable.itemDetailMap)) detail.isTradable = hrid !== item('vise');
    // Processing makes one item of a log: lumber
    delete tradable.actionDetailMap['/actions/crafting/torch'];
    // A log takes a second to gather, a craft ten
    const timed = (holdings) => ({ ...stateOf(holdings), gameData: tradable, craftSeconds: () => 10 });
    const set = (...names) => new Set(names.map(item));
    const buyRows = (plan) => plan.buy.map((row) => `${row.itemHrid.slice(7)} ${row.have}+${row.coming}/${row.need}`);

    beforeEach(() => {
        game.gameData = tradable;
        game.prices = { log: 5, lumber: 100, bench: 1000 };
    });
    afterEach(() => Object.assign(game, { listings: [], actions: [], inventory: [] }));

    it.each([
        ['a bought middle', [more('bench', 2)], {}, ['lumber'], ['lumber 0+0/8'], {}, ['bench 2/0/0'], 20],
        // 20 lumber short of 28, for 2 benches (8) and the shed (10) and 10 more
        [
            'shared by three, partly held and queued',
            [more('bench', 2), shed, more('lumber', 10)],
            { bag: { lumber: 5 }, coming: { lumber: 3 } },
            ['lumber'],
            ['lumber 5+3/28'],
            { coin: 100 },
            // The 3 being made can be queued behind: 8 lumber are there for both benches
            ['bench 2/1/2'],
            20,
        ],
        ['a bought target', [more('bench', 2)], { bag: { lumber: 9 } }, ['bench'], ['bench 0+0/2'], {}, [], null],
        ['a bought raw item', [more('lumber', 3)], {}, ['log'], ['log 0+0/6'], {}, ['lumber 3/0/0'], 30],
        [
            'a bought upgrade item is waited for',
            [more('vise', 1)],
            { bag: { lumber: 1 } },
            ['bench'],
            ['bench 0+0/1'],
            { lumber: 0 },
            ['vise 1/0/0'],
            10,
        ],
        [
            'a bought item in hand',
            [more('bench', 1)],
            { bag: { lumber: 4 } },
            ['lumber'],
            ['lumber 4+0/4'],
            {},
            ['bench 1/1/1'],
            10,
        ],
    ])('plans %s', (_name, targets, holdings, buys, rows, short, steps, craftTime) => {
        const plan = buildCraftPlan(targets, timed(holdings), { buys: set(...buys) });

        expect(buyRows(plan)).toEqual(rows);
        expect(summary(plan)).toEqual({ short, steps });
        expect(plan.time).toMatchObject({
            gather: null,
            craft: craftTime,
            uncounted: short.coin ? [item('coin')] : [],
        });
    });

    // 36,000 an hour is 10 a second: a gathered log costs 10, a craft 100
    const RATE = 36000;
    it.each([
        ['gathered inputs are free with time left out', { lumber: 5 }, 0, {}, [], { make: 3 }],
        // The logs cost 5: 10 a lumber, 40 for the bench
        [
            'inputs the player cannot gather are not',
            { lumber: 9, bench: 30 },
            0,
            { blocked: ['woodcutting'] },
            ['bench'],
            { buy: 1 },
        ],
        // 2 bought logs and a craft make 110, over 100. The logs then drop off
        ['time counted', {}, RATE, {}, ['lumber'], { buy: 1, make: 1 }],
        ['a tie stays on Make', { lumber: 110 }, RATE, {}, ['log'], { buy: 1, make: 2 }],
        ['a tie without time', { lumber: 10 }, 0, {}, [], { make: 3 }],
        // With the logs bought at 40 it would take 540 to make
        ['a target cheaper to buy', { bench: 430 }, RATE, {}, ['bench'], { buy: 1 }],
        // The parts are in the bag, so making costs its own 100 of time, or nothing
        ['parts in the bag cost nothing', { bench: 300 }, 0, { bag: { lumber: 4 } }, [], { make: 1 }],
        ['parts on their way cost nothing', { bench: 300 }, RATE, { coming: { lumber: 4 } }, [], { make: 1 }],
        // One lumber is still to buy: 100 and the craft
        ['only the short part counts', { bench: 210 }, RATE, { bag: { lumber: 3 } }, ['lumber'], { buy: 1, make: 1 }],
        // Gathered at 10 a log: 120 a lumber, 580 a bench. A log's own switch is left as it is
        ['no price is never chosen', { log: null }, RATE, {}, ['lumber'], { buy: 1, make: 1 }],
        ['no price, on the plan', { log: null, lumber: 900 }, RATE, {}, [], { make: 2, unpriced: 1 }],
        // Logs the player cannot gather have no price: the lumber costs nobody knows what, and so does the bench
        ['an input of unknown cost', { log: null }, 0, { blocked: ['woodcutting'] }, [], { unpriced: 1, unknown: 2 }],
        ['an estimated price', { log: '~5' }, RATE, {}, ['lumber'], { buy: 1, make: 1 }],
        ['a craft whose parts are at one', { lumber: '~5' }, RATE, {}, ['log'], { buy: 1, make: 1, unknown: 1 }],
        [
            'an input at one, which only its price can tell',
            { log: '~5' },
            0,
            { blocked: ['woodcutting'] },
            [],
            { unknown: 3 },
        ],
        ['a level too low', {}, 0, { blocked: ['crafting'] }, ['bench'], { buy: 1 }],
        [
            'a level too low and no price',
            { bench: null },
            RATE,
            { blocked: ['crafting'] },
            ['lumber'],
            { buy: 1, unpriced: 1 },
        ],
        ['an unknown time', {}, RATE, { rate: { gathered: 0, processed: 0, ratio: 0 } }, [], { unknown: 3 }],
        // Processing turns some logs into lumber as they drop: 20 of logs and 100 of time, not 25 and 100
        [
            'logs quicker for what Processing makes',
            { log: null, lumber: 122 },
            RATE,
            { rate: { gathered: 3600, processed: 360, ratio: 2, processedItemHrid: item('lumber') } },
            [],
            { make: 2, unpriced: 1 },
        ],
        ['only what is short', {}, RATE, { bag: { lumber: 4 } }, [], { make: 1 }],
    ])('sets the cheapest: %s', (_name, prices, rate, holdings, bought, counts) => {
        Object.assign(game.prices, prices);

        const result = cheapestSwitches([more('bench', 1)], timed(holdings), { rate, buys: new Set() });

        expect(result).toEqual({
            changes: bought.map((name) => [item(name), true]),
            ...{ buy: 0, make: 0, unpriced: 0, unknown: 0 },
            ...counts,
        });
    });

    it.each([
        ['a bench of held lumber', { bench: 300 }, 0, { bag: { lumber: 4 } }, [], { side: 'make', materials: 0 }],
        // The other 3 lumber are bought
        [
            'the short part alone',
            { bench: 300 },
            0,
            { bag: { lumber: 1 } },
            ['lumber'],
            { side: 'make', materials: 300, why: 'tie', ungathered: false },
        ],
        ['free logs', {}, 0, {}, [], { side: 'make', materials: 0, seconds: 58, ungathered: true }],
        ['timed logs', {}, RATE, {}, [], { side: 'make', materials: 0, seconds: 58, ungathered: false }],
        ['a part at an estimate', { lumber: '~5' }, 0, {}, ['lumber'], { why: 'estimated', roughMaterials: true }],
        ['its own price an estimate', { bench: '~5' }, 0, {}, ['bench'], { why: 'estimated', side: 'buy' }],
    ])('judges %s by what is left to pay', (_name, prices, rate, holdings, buys, expected) => {
        Object.assign(game.prices, prices);
        const state = timed(holdings);
        const options = { rate, buys: set(...buys) };
        const plan = buildCraftPlan([more('bench', 1)], state, options);

        expect(judgePlan([more('bench', 1)], state, plan, options)(item('bench'))).toMatchObject(expected);
    });

    it('names the estimated in the total', () => {
        game.prices.lumber = '~7';
        const { buy } = buildCraftPlan([more('bench', 1)], timed(), { buys: set('lumber') });

        expect(buyTotal(buy)).toEqual({ total: 28, unpriced: [], estimated: [item('lumber')], short: 1 });
    });

    /** Recipes of recipes from a seeded draw: `size` crafts, each of up to three earlier items */
    function tangle(size, seed) {
        let last = seed;
        const draw = (most) => (last = (last * 48271) % 2147483647) % most;
        const gameData = { ...tradable, itemDetailMap: {}, actionDetailMap: {} };
        const prices = {};
        const names = Array.from({ length: size }, (_, at) => `m${at}`);
        for (const [at, name] of names.entries()) {
            gameData.itemDetailMap[item(name)] = { name, isTradable: true };
            prices[name] = [null, `~${1 + draw(500)}`][draw(12)] ?? (draw(12) ? 1 + draw(at * 90 + 60) : null);
            const parts = Object.fromEntries(
                Array.from({ length: Math.min(at, 1 + draw(3)) }, () => [names[draw(at)], 1 + draw(4)])
            );
            gameData.actionDetailMap[`/actions/${at < 6 ? 'woodcutting' : 'crafting'}/${name}`] =
                at < 6 ? gather('woodcutting', name, 1) : craft('crafting', name, parts);
        }
        const targets = [names.at(-1), names.at(-2), names.at(-5)].map((name) => more(name, 1 + draw(5)));
        return { targets, prices, state: { ...timed({ bag: { m7: draw(9), m9: draw(9) } }), gameData } };
    }

    it('changes nothing on a second press, whatever the recipes share', () => {
        for (let seed = 1; seed <= 60; seed++) {
            const drawn = tangle(14, seed * 7919);
            game.gameData = drawn.state.gameData;
            game.prices = drawn.prices;
            const rate = seed % 2 ? RATE : 0;
            const buys = new Set(seed % 3 ? [] : [item('m8'), item('m11')]);
            const first = cheapestSwitches(drawn.targets, drawn.state, { rate, buys });
            for (const [itemHrid, on] of first.changes) buys[on ? 'add' : 'delete'](itemHrid);
            const again = cheapestSwitches(drawn.targets, drawn.state, { rate, buys });

            expect([seed, again]).toEqual([seed, { ...first, changes: [] }]);
        }
    });

    it('leaves alone what only drops, and prices what it goes into by it', () => {
        const withGem = structuredClone(tradable);
        withGem.actionDetailMap['/actions/crafting/bench'].inputItems.push({ itemHrid: item('gem'), count: 1 });
        game.prices.gem = 2000;

        // The bench would take a gem of 2,000 and sells at 1,000; with it bought nothing else is asked for
        const state = { ...timed(), gameData: withGem };
        const of = (name) => cheapestSwitches([more(name, 1)], state, { rate: 0, buys: new Set() });
        expect(of('gem')).toMatchObject({ changes: [], buy: 0, unknown: 1 });
        expect(of('bench')).toMatchObject({ changes: [[item('bench'), true]], buy: 1, unknown: 0 });
    });

    it('puts back on Make what is dearer to buy now, and leaves what has no price where it is', () => {
        game.prices.log = null;
        const options = { rate: RATE, buys: set('lumber', 'log') };
        game.prices.lumber = 900;

        // The log is bought at a price nobody knows, so what it goes into cannot be compared
        expect(cheapestSwitches([more('lumber', 1)], timed(), options).changes).toEqual([]);
        expect(cheapestSwitches([more('lumber', 1)], timed(), { rate: RATE, buys: set('lumber') }).changes).toEqual([
            [item('lumber'), false],
        ]);
    });

    it('shops for what is short, at the total Missing Mats shows', async () => {
        const { materialsFromList, missingBuyTotal } = await import('../actions/missing-materials-button.js');
        Object.assign(game.prices, { milk: null });
        game.inventory = [{ itemHrid: item('lumber'), count: 5, enhancementLevel: 0 }];
        // One bench queued: 4 of the 5 lumber are spoken for
        game.actions = [
            { ordinal: 0, actionHrid: '/actions/crafting/bench', hasMaxCount: true, maxCount: 1, currentCount: 0 },
        ];
        game.listings = [
            { itemHrid: item('lumber'), isSell: false, unclaimedItemCount: 2, orderQuantity: 2, filledQuantity: 2 },
        ];
        game.efficiency = { totalEfficiency: 0, efficiencyMultiplier: 1, actionTime: 6 };
        const targets = [more('bench', 3), more('cheese', 1)];
        const { buy } = buildCraftPlan(targets, undefined, { buys: set('lumber', 'milk') });

        const bill = materialsFromList(billLines(buy), 'craft-planner');

        // 2 benches are left to make: 8 lumber, of which 1 is free and 2 are to collect
        expect(bill.map(({ itemHrid, missing }) => [itemHrid, missing])).toEqual([
            [item('lumber'), 5],
            [item('milk'), 2],
        ]);
        expect(buyTotal(buy)).toEqual({ total: 500, unpriced: [item('milk')], estimated: [], short: 2 });
        expect(missingBuyTotal(bill)).toMatchObject({ total: 500, unpriced: ['milk'] });
    });
});

describe('readCraftPlanState', () => {
    beforeEach(() => {
        game.gameData = GAME;
        game.efficiency = {
            actionTime: 6,
            efficiencyMultiplier: 1.5,
            totalGathering: 0.5,
            abundance: 0,
            processingBonus: 0,
        };
        game.inventory = [
            { itemHrid: item('log'), count: 20, itemLocationHrid: '/item_locations/inventory', enhancementLevel: 0 },
            { itemHrid: item('lumber'), count: 1, itemLocationHrid: '/item_locations/inventory', enhancementLevel: 5 },
        ];
        const queued = { isDone: false, hasMaxCount: true, currentCount: 2, characterLoadoutID: 0 };
        game.actions = [
            { ...queued, actionHrid: '/actions/crafting/lumber', maxCount: 7, ordinal: 1 },
            { ...queued, actionHrid: '/actions/woodcutting/tree', maxCount: 6, ordinal: 2 },
            { actionHrid: '/actions/crafting/bench', hasMaxCount: false, isDone: false, ordinal: 3 },
        ];
    });

    it('reads the +0 bag, the finite queue and the gathering speed, with no price anywhere', () => {
        const state = readCraftPlanState();

        expect(state.bag.get(item('lumber'))).toBeUndefined();
        expect(state.use.get(item('log'))).toBe(10);
        // 5 lumber crafts left; 4 tree actions of 2 x 1.5 logs
        expect(state.coming.get(item('lumber'))).toBe(5);
        expect(state.coming.get(item('log'))).toBe(12);
        expect(state.endless).toEqual(['/actions/crafting/bench']);
        game.skills = [
            { skillHrid: '/skills/woodcutting', level: 1 },
            { skillHrid: '/skills/milking', level: 49 },
        ];
        expect(state.eligibility(GAME.actionDetailMap['/actions/woodcutting/tree']).status).toBe('available');
        expect(state.eligibility(GAME.actionDetailMap['/actions/milking/cow']).status).toBe('blocked');
        expect(state.artisanBonus('/action_types/crafting')).toBe(0);
        // 600 actions an hour x 1.5 efficiency x 3 logs
        expect(state.gatherRate(GAME.actionDetailMap['/actions/woodcutting/tree'], item('log')).gathered).toBe(2700);
    });

    const row = (actionHrid, ordinal, extra = {}) => ({
        actionHrid,
        ordinal,
        isDone: false,
        hasMaxCount: true,
        currentCount: 0,
        maxCount: 3,
        characterLoadoutID: 0,
        ...extra,
    });
    const hash = `1::/item_locations/inventory::${item('bench')}::0`;

    it.each([
        // [case, queue, lumber coming, vise coming, logs used]
        ['a craft with nothing to make it from', [row('/actions/crafting/lumber', 1)], undefined, undefined, 0],
        [
            'the same craft behind the row that gathers its logs',
            [row('/actions/woodcutting/tree', 1), row('/actions/crafting/lumber', 2)],
            3,
            undefined,
            6,
        ],
        [
            'an upgrade craft queued without its item',
            [row('/actions/crafting/vise', 1, { primaryItemHash: '' })],
            undefined,
            undefined,
            0,
        ],
    ])('counts only what the game will really make: %s', (_case, queue, lumber, vise, logs) => {
        game.inventory = [];
        game.actions = queue;

        const state = readCraftPlanState();

        expect(state.coming.get(item('lumber'))).toBe(lumber);
        expect(state.coming.get(item('vise'))).toBe(vise);
        expect(state.use.get(item('log')) || 0).toBe(logs);
    });

    it.each([
        ['with a character id', hash],
        ['without one', `/item_locations/inventory::${item('bench')}::0`],
    ])('counts an upgrade craft that carries its item, hashed %s', (_case, primaryItemHash) => {
        const held = { itemLocationHrid: '/item_locations/inventory', enhancementLevel: 0 };
        game.inventory = [
            { ...held, itemHrid: item('lumber'), count: 3 },
            { ...held, itemHrid: item('bench'), count: 1 },
        ];
        game.actions = [row('/actions/crafting/vise', 1, { maxCount: 1, primaryItemHash })];

        expect(readCraftPlanState().coming.get(item('vise'))).toBe(1);
    });

    it('counts nothing behind a gathering row that never ends', () => {
        game.inventory = [];
        game.actions = [
            row('/actions/woodcutting/tree', 1, { hasMaxCount: false }),
            row('/actions/woodcutting/tree', 2),
        ];

        const state = readCraftPlanState();

        expect(state.coming.get(item('log'))).toBeUndefined();
        expect(buildCraftPlan([more('lumber', 1)], state).behind).toEqual(['/actions/woodcutting/tree']);
    });

    it('counts a worn +0 copy as held, and not as stock for a craft', () => {
        game.inventory = [{ itemHrid: item('bench'), count: 1, itemLocationHrid: '/item_locations/main_hand' }];
        game.actions = [];

        const state = readCraftPlanState();

        expect(state.bag.get(item('bench'))).toBeUndefined();
        const target = { type: 'item', itemHrid: item('bench'), count: 1, mode: 'more', start: 1 };
        expect(buildCraftPlan([target], state).targets[0].done).toBe(false);
        expect(buildCraftPlan([{ ...target, mode: 'have' }], state).targets[0].done).toBe(true);
    });

    const bench = { itemHrid: item('bench'), count: 30, itemLocationHrid: '/item_locations/inventory' };
    const listing = (fields) => ({
        isSell: true,
        itemHrid: item('bench'),
        enhancementLevel: 0,
        orderQuantity: 10,
        filledQuantity: 0,
        unclaimedItemCount: 0,
        status: '/market_listing_status/active',
        ...fields,
    });
    it.each([
        ['enhanced to +1', [{ ...bench, enhancementLevel: 1 }], [], undefined],
        ['listed for sale', [{ ...bench, count: 20 }], [listing({})], undefined],
        [
            'returned and not collected',
            [{ ...bench, count: 20 }],
            [listing({ unclaimedItemCount: 10, status: '/market_listing_status/expired' })],
            undefined,
        ],
        ['sold in part', [{ ...bench, count: 20 }], [listing({ filledQuantity: 4 })], 26],
        [
            'listed, with a stack row for the listing too',
            [
                { ...bench, count: 15 },
                { ...bench, count: 10, itemLocationHrid: '/item_locations/market_listing' },
            ],
            [listing({})],
            25,
        ],
    ])('lowers a start only for copies no longer owned: %s', (_case, inventory, listings, lower) => {
        game.inventory = inventory;
        game.actions = [];
        game.listings = listings;
        const target = { type: 'item', itemHrid: item('bench'), count: 1, mode: 'more', start: 30 };

        const [entry] = buildCraftPlan([target], readCraftPlanState()).targets;

        expect(entry.lower).toBe(lower);
        expect(entry.done).toBe(false);
        game.listings = [];
    });

    it('does not count a listed copy as held', () => {
        game.inventory = [{ itemHrid: item('bench'), count: 1, itemLocationHrid: '/item_locations/market_listing' }];
        game.actions = [];

        const state = readCraftPlanState();

        const target = { type: 'item', itemHrid: item('bench'), count: 1, mode: 'have' };
        expect(buildCraftPlan([target], state).targets[0].done).toBe(false);
    });

    it('bills nothing for a craft behind a gathering row that never ends', () => {
        const held = { itemLocationHrid: '/item_locations/inventory', enhancementLevel: 0 };
        game.inventory = [{ ...held, itemHrid: item('log'), count: 6 }];
        game.actions = [
            row('/actions/woodcutting/tree', 1, { hasMaxCount: false }),
            row('/actions/crafting/lumber', 2),
        ];

        const state = readCraftPlanState();

        expect(state.use.get(item('log')) || 0).toBe(0);
    });

    it('leaves out what the reservation ledger claims for another plan', async () => {
        vi.spyOn(config, 'getSetting').mockImplementation((key) => key === 'inventoryReservations');
        vi.spyOn(storage, 'tryGet').mockResolvedValue({ found: false, value: null });
        vi.spyOn(storage, 'update').mockImplementation(async (_key, mutate) => ({ written: true, value: mutate() }));
        _resetReservations();
        await reserve('goal:a', [{ itemHrid: item('log'), count: 15 }]);
        game.actions = [];

        const state = readCraftPlanState();
        expect(state.bag.get(item('log'))).toBe(5);
        // An item target is met by what the bag holds, claimed or not
        expect(state.held.get(item('log'))).toBe(20);

        vi.restoreAllMocks();
        _resetReservations();
    });
});

describe('shrine targets', () => {
    const BLUE = '/items/blue_guild_credit';
    const PURPLE = '/items/purple_guild_credit';
    const TOKEN = '/items/guild_token';
    const TEMPO = '/guild_buffs/tempo_skilling';
    const converts = (...list) => ({
        guildCreditConversions: list.map(([creditItemHrid, itemCount, creditCount]) => ({
            creditItemHrid,
            itemCount,
            creditCount,
        })),
    });
    const level = (guildTokenCost, blue, purple) => ({
        guildTokenCost,
        creditCosts: [{ itemHrid: BLUE, count: blue }, ...(purple ? [{ itemHrid: PURPLE, count: purple }] : [])],
    });
    const gameData = {
        ...GAME,
        itemDetailMap: {
            ...GAME.itemDetailMap,
            // Not the built-in rate (1 for 10), so the published one is what gets read
            [TOKEN]: { name: 'guild token', ...converts([BLUE, 3, 8]) },
            [item('log')]: { name: 'log', ...converts([BLUE, 3, 2]) },
            [item('milk')]: { name: 'milk', ...converts([BLUE, 1, 100]) },
            [item('cheese')]: { name: 'cheese', ...converts([PURPLE, 1, 5]) },
            [item('gem')]: { name: 'gem', ...converts([BLUE, 1, 1], [PURPLE, 1, 1]) },
        },
        guildBuffDetailMap: {
            [TEMPO]: { levelCosts: { 1: level(5, 100), 2: level(7, 20, 12), 3: level(9, 40, 3) } },
        },
    };
    const shrineState = ({ current = 1, guild = 'ok', ...holdings } = {}) => ({
        ...stateOf(holdings),
        gameData,
        shrine: () => ({ guild, level: () => current }),
    });
    const shrine = (targetLevel, pays = { [BLUE]: item('log'), [PURPLE]: item('cheese') }) => ({
        type: 'shrine',
        buffHrid: TEMPO,
        targetLevel,
        pays,
    });
    const shorts = (plan) => summary(plan).short;

    it.each([
        // Level 2 only: 7 tokens, 20 blue = 10 exchanges of 3 logs, 12 purple = 3 cheese (6 milk)
        ['levels above the current one', [shrine(2)], {}, { guild_token: 7, log: 30, milk: 6 }],
        // 7 blue held leaves 13: 7 exchanges. 1 cheese held of 3. 3 tokens held of 7
        [
            'held credits, tokens and items come off first',
            [shrine(2)],
            { bag: { blue_guild_credit: 7, guild_token: 3, cheese: 1, log: 1 } },
            { guild_token: 4, log: 20, milk: 4 },
        ],
        // 20 blue = 1 milk for 100: the 80 left over pay level 3's 40, and the 3 purple left over pay its 3
        [
            'what an exchange leaves over pays the next target',
            [shrine(2, { [BLUE]: item('milk'), [PURPLE]: item('cheese') }), shrine(3)],
            {},
            { guild_token: 16, milk: 7 },
        ],
        [
            'one item paying two colors is asked for both',
            [shrine(2, { [BLUE]: item('gem'), [PURPLE]: item('gem') })],
            { bag: { gem: 2 } },
            { guild_token: 7, gem: 30 },
        ],
        // 20 blue = 3 exchanges of 3 tokens, on the 7 the level costs
        [
            'tokens picked',
            [shrine(2, { [BLUE]: 'tokens', [PURPLE]: item('cheese') })],
            {},
            { guild_token: 16, milk: 6 },
        ],
        ['a level already reached', [shrine(1)], {}, {}],
    ])('%s', (_name, targets, holdings, short) => {
        expect(shorts(buildCraftPlan(targets, shrineState(holdings)))).toEqual(short);
    });

    it('leaves a color with no pick, or one that no longer converts, open', () => {
        const [result] = buildCraftPlan([shrine(2, { [PURPLE]: item('log') })], shrineState()).targets;

        expect(result).toMatchObject({ done: false, covered: false });
        expect(result.shrine.colors).toEqual([
            { creditHrid: BLUE, owed: 20, pick: null, item: null },
            { creditHrid: PURPLE, owed: 12, pick: item('log'), item: null },
        ]);
    });

    it.each([
        ['no guild', { guild: 'none' }, 'You are not in a guild'],
        ['guild data not loaded', { guild: 'unloaded' }, 'Guild data not loaded'],
        ['a buff level nothing has sent', { current: null }, 'Guild data not loaded'],
    ])('asks for nothing with %s', (_name, holdings, reason) => {
        const plan = buildCraftPlan([shrine(2)], shrineState(holdings));

        expect(plan.unknown[0].reason).toContain(reason);
        expect(shorts(plan)).toEqual({});
    });

    // Levels 1 and 2 cost 120 blue (180 logs, 2 milk or 120 gems) and 12 purple (3 cheese or 12 gems). Milk needs
    // a level the player lacks, so cheese cannot be made from what they can gather
    it.each([
        ['something gathered; no craft with a part out of reach', {}, {}, { [BLUE]: item('log') }],
        ['a craft of gathered parts', { blocked: [] }, {}, { [PURPLE]: item('cheese'), [BLUE]: item('milk') }],
        ['an item held in enough copies', { bag: { gem: 120 } }, {}, { [BLUE]: item('gem'), [PURPLE]: item('gem') }],
        [
            'the held item it takes the smallest share of',
            { bag: { cheese: 3, gem: 1000 } },
            {},
            { [BLUE]: item('gem'), [PURPLE]: item('gem') },
        ],
        ['a held item too few to cover', { bag: { gem: 11 } }, {}, { [BLUE]: item('log') }],
        ['a held item a loadout names', { bag: { gem: 120 } }, { used: ['gem'] }, { [BLUE]: item('log') }],
        ['tokens where ticked', {}, { tokens: [BLUE, PURPLE] }, { [BLUE]: 'tokens', [PURPLE]: 'tokens' }],
    ])('starts with %s', (_name, holdings, { used = [], tokens = [] }, pays) => {
        const state = shrineState({ current: 0, blocked: ['milking'], ...holdings });
        state.inUse = () => new Set(used.map(item));

        expect(defaultShrinePays(state, TEMPO, 2, new Set(tokens))).toEqual(pays);
    });

    // 20 blue and 12 purple are owed. Gem gives 1 a piece; relic 15,000, and the charm is worn equipment
    it.each([
        ['the item wasting least, however many it takes', { gem: 120, bar: 100 }, item('gem')],
        ['no equipment and nothing worth far more than is owed', { relic: 1, charm: 5 }, undefined],
    ])('starts with %s', (_name, bag, pick) => {
        const state = shrineState({ current: 0, blocked: ['milking', 'woodcutting'], bag });
        state.gameData = {
            ...gameData,
            itemDetailMap: {
                ...gameData.itemDetailMap,
                [item('relic')]: {
                    name: 'Relic',
                    guildCreditConversions: [{ creditItemHrid: BLUE, itemCount: 1, creditCount: 15000 }],
                },
                [item('bar')]: {
                    name: 'Bar',
                    guildCreditConversions: [{ creditItemHrid: BLUE, itemCount: 1, creditCount: 50 }],
                },
                [item('charm')]: {
                    name: 'Charm',
                    equipmentDetail: { type: '/equipment_types/charm' },
                    guildCreditConversions: [{ creditItemHrid: BLUE, itemCount: 1, creditCount: 20 }],
                },
            },
        };

        expect(defaultShrinePays(state, TEMPO, 2)[BLUE]).toBe(pick);
    });

    it('says the level the guild has built when the target is above it', () => {
        const state = shrineState();
        state.shrine = () => ({ guild: 'ok', level: () => 1, built: () => 2 });
        const [below, above] = buildCraftPlan([shrine(2), shrine(3)], state).targets;

        expect([below.shrine.built, above.shrine.built]).toEqual([null, 2]);
    });
});

describe('gathering steps', () => {
    const drop = (name, dropRate = 1, minCount = 1, maxCount = 3) => ({
        itemHrid: item(name),
        dropRate,
        minCount,
        maxCount,
    });
    const plain = { gathering: 0, abundance: 0, processing: 0, repeats: 1 };
    const tea = { ...plain, processing: 0.15, repeats: 2.5 };

    // Each count was checked against 20,000 simulated runs: short in about 1 of 20 or fewer
    it.each([
        ['a need of 1', drop('log'), 1, plain, 2],
        ['no efficiency read', drop('log'), 100, { ...plain, repeats: 0 }, 55],
        ['a huge need, little over the average', drop('log'), 100000, plain, 50151],
        ['a rare drop', drop('log', 0.05, 1, 1), 1, plain, 70],
        ['Processing with a need of 1', drop('log'), 1, tea, 5],
        ['Processing', drop('log'), 500, tea, 318],
        [
            'gathering bonus and Abundance',
            drop('log'),
            200,
            { ...plain, gathering: 0.3, abundance: 0.05, repeats: 1.4 },
            80,
        ],
    ])('counts %s', (_name, table, need, odds, count) => {
        expect(gatherCount({ dropTable: [table] }, item('log'), need, odds)).toBe(count);
    });

    // The unit: what the walk types is what the queued row is credited with
    it('is credited by the plan with what it was counted for', () => {
        game.gameData = GAME;
        game.inventory = [];
        game.actions = [];
        game.efficiency = {
            actionTime: 6,
            efficiencyMultiplier: 2.5,
            totalGathering: 0.3,
            processingBonus: 0.15,
        };
        const state = readCraftPlanState();
        const [row] = buildCraftPlan([more('log', 500)], state).gather;
        const action = GAME.actionDetailMap[row.actionHrid];
        const count = gatherCount(action, row.itemHrid, row.short, row.odds);
        game.actions = [
            { id: 1, ordinal: 0, actionHrid: row.actionHrid, hasMaxCount: true, maxCount: count, currentCount: 0 },
        ];

        const coming = readCraftPlanState().coming.get(row.itemHrid);

        expect(row.odds).toEqual({ gathering: 0.3, abundance: 0, processing: 0.15, repeats: 2.5 });
        expect(coming).toBeGreaterThanOrEqual(500);
        expect(coming).toBe(gatherYield(action, row.itemHrid, count, row.odds));
    });

    it('makes one step of an action, counted for the item that needs most', () => {
        const gameData = { actionDetailMap: { farm: { dropTable: [drop('log'), drop('milk', 0.5)] } } };
        const row = (name, extra) => ({ itemHrid: item(name), actionHrid: 'farm', odds: plain, short: 10, ...extra });
        const gather = [row('log'), row('milk'), row('gem', { level: { level: 5 } }), row('gem', { odds: null })];

        expect(gatherSteps({ gather }, gameData)).toEqual([
            {
                actionHrid: 'farm',
                count: gatherCount(gameData.actionDetailMap.farm, item('milk'), 10, plain),
                items: [
                    { itemHrid: item('log'), odds: plain },
                    { itemHrid: item('milk'), odds: plain },
                ],
            },
        ]);
        expect(gatherSteps({ gather, behind: ['farm'] }, gameData)).toEqual([]);
    });
});
