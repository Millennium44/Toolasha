/** @vitest-environment happy-dom
 *
 * The Roadmap view, through its own buttons and the real planner. The game is made up: a skill makes 1,000,000 an hour,
 * and each piece adds a share to that. What is faked is what the view reads (the character, the prices, storage and the
 * net worth history), so each ending, a stop, a character switch and a login are reached the way a player reaches them.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const world = vi.hoisted(() => ({
    id: 900001,
    state: null,
    ambient: 'calm',
    prices: 'today',
    records: {},
    readFails: false,
    writeFails: false,
    points: [],
    game: null,
    ready: null,
    listeners: {},
    pricings: null,
    settings: {},
    readGate: null,
    volumes: {},
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key) => {
            await world.readGate;
            if (world.readFails) return null;
            const value = world.records[key];
            return value === undefined ? { found: false, value: null } : { found: true, value };
        },
        update: async (key, change) => {
            const value = change(world.records[key] ?? null);
            if (value === undefined || world.writeFails) return { written: false };
            world.records[key] = value;
            return { written: true, value };
        },
    },
}));
vi.mock('../networth/networth-history.js', () => ({
    default: {
        get characterId() {
            return world.id;
        },
        getGrowthHistory: () => world.points,
    },
}));
vi.mock('../planner/pricing-inputs.js', () => ({ pricingInputs: () => world.prices }));
vi.mock('../planner/market-liquidity.js', async (importOriginal) => ({
    ...(await importOriginal()),
    cachedDailyVolume: (itemHrid) => world.volumes[itemHrid] || null,
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { whenReady: () => world.ready || Promise.resolve(true) },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    loadoutSnapshot: () => null,
}));
vi.mock('../../utils/account-state.js', async (importOriginal) => ({
    ...(await importOriginal()),
    captureAccountState: () => world.state,
    ambientKey: () => world.ambient,
}));
vi.mock('./skilling-adapter.js', async (importOriginal) => ({
    ...(await importOriginal()),
    skillingRates: () => [{ actionHrid: '/actions/milking/cow', goldPerHour: 1_000_000, known: true }],
}));
vi.mock('./roadmap-planner.js', async (importOriginal) => ({
    ...(await importOriginal()),
    liveAdapters: () => world.game,
    livePricings: () => world.pricings || [{ id: 'player' }],
}));

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import {
    ACCOUNT_CLIENT_DATA,
    buildBenchAccounts,
    buildHardAccounts,
    gearPurchase,
} from '../../__fixtures__/account-states.js';
import { createRoadmapView } from './roadmap-ui.js';

const M = 1_000_000;
const MILKING = '/action_types/milking';
const NECK = 'necklace_of_efficiency';
const neck = (coins = 10 * M, overrides = {}) => gearPurchase(NECK, 'neck', coins, overrides);
const KEY = 'roadmapInputs_900001';

/** Adapters over a made-up game: `adds` is what each piece adds to the income, `sells` what a buyer pays for it */
function gameOf({ offers = [], adds = {}, sells = {}, rate = {}, roomAdds = 0, ...rest } = {}) {
    return {
        rates: (state, actionType) => {
            let share = roomAdds * ((state.houseRooms['/house_rooms/dairy_barn'] || 1) - 1);
            for (const piece of Object.values(state.kits[actionType].equipment)) {
                share += adds[piece.itemHrid.replace('/items/', '')] || 0;
            }
            return [
                {
                    actionHrid: '/actions/milking/cow',
                    requiredLevel: 1,
                    goldPerHour: 1_000_000 * (1 + share),
                    xpPerHour: 0,
                    known: true,
                    unpriced: [],
                    saleCapPerHour: null,
                    countsUpgradeCrafts: false,
                    ...rate,
                },
            ];
        },
        purchases: (_state, _hours, { excluded = new Set() } = {}) => offers.filter(({ id }) => !excluded.has(id)),
        inputs: () => world.prices,
        account: () => 'same',
        levelXp: [0, 0],
        salePrice: ({ itemHrid }) => {
            const name = itemHrid.replace('/items/', '');
            return name in sells ? sells[name] : 9 * M;
        },
        ...rest,
    };
}

const account = (overrides = {}) =>
    structuredClone({ ...buildBenchAccounts(0)[1], characterId: world.id, coins: 10 * M, ...overrides });

const record = (fields = {}) => ({
    v: 1,
    characterId: 900001,
    horizonDays: { value: null, at: 0 },
    shares: { value: { [MILKING]: 1 }, at: 1 },
    otherIncomePerDay: { value: null, at: 0 },
    excluded: {},
    ...fields,
});

let container;
let view;

const text = () => container.textContent;
const buttons = () => [...container.querySelectorAll('button')];
const press = (label) => {
    const found = buttons().find((node) => node.textContent.startsWith(label));
    if (!found) throw new Error(`No button "${label}" in: ${text()}`);
    found.click();
};
const open = async () => {
    view = createRoadmapView(container);
    await vi.waitFor(() => expect(text()).not.toContain('Reading your choices'));
};
/** Press Plan and wait for the run to end */
const plan = async () => {
    press('Plan');
    await vi.waitFor(() => expect(view.running).toBe(false));
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
/** A ready() that holds the run until it is let go */
const hold = () => {
    let release;
    world.ready = new Promise((resolve) => (release = resolve));
    return () => release(true);
};
const simple = (overrides = {}) => gameOf({ offers: [neck()], adds: { [NECK]: 0.1 }, ...overrides });

beforeEach(() => {
    Object.assign(world, {
        id: 900001,
        ambient: 'calm',
        prices: 'today',
        records: { [KEY]: record() },
        readFails: false,
        writeFails: false,
        points: [{ t: Date.now(), total: 1 }],
        ready: null,
        listeners: {},
        pricings: null,
        settings: {},
        readGate: null,
        volumes: {},
        game: simple(),
    });
    world.state = account();
    vi.spyOn(dataManager, 'getInitClientData').mockReturnValue(ACCOUNT_CLIENT_DATA);
    vi.spyOn(dataManager, 'getCurrentCharacterId').mockImplementation(() => world.id);
    vi.spyOn(dataManager, 'getCurrentActions').mockReturnValue([]);
    vi.spyOn(dataManager, 'getInventory').mockReturnValue([]);
    vi.spyOn(dataManager, 'getHouseRooms').mockReturnValue(new Map());
    vi.spyOn(config, 'getSetting').mockImplementation((key) => world.settings[key] ?? true);
    vi.spyOn(dataManager, 'getSkills').mockReturnValue([{ skillHrid: '/skills/milking', level: 55 }]);
    vi.spyOn(dataManager, 'on').mockImplementation((event, fn) => (world.listeners[event] = fn));
    vi.spyOn(dataManager, 'off').mockImplementation((event) => delete world.listeners[event]);
    container = document.createElement('div');
    document.body.appendChild(container);
});

afterEach(() => {
    view?.destroy();
    view = null;
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('before a plan', () => {
    test('nothing runs until the button is pressed', async () => {
        const rates = vi.spyOn(world.game, 'rates');
        await open();
        await settle();
        expect(rates).not.toHaveBeenCalled();
        expect(text()).toContain('Plan the next 30 days');
        expect(text()).toContain('Skills (your choice): Milking 100%');
        expect(text()).toContain('from your net worth history (last 14 days)');
    });

    test('an unreadable record is said, and pressing Plan plans nothing', async () => {
        world.readFails = true;
        const rates = vi.spyOn(world.game, 'rates');
        await open();
        expect(text()).toContain('could not be read');
        await plan();
        expect(text()).toContain('nothing was planned');
        expect(rates).not.toHaveBeenCalled();
    });
});

describe('a plan', () => {
    test('says what to buy next, what it costs, how much further ahead and what is left out', async () => {
        await open();
        await plan();
        expect(text()).toContain('By day 30 the plan ends +70.6M ahead of carrying on.');
        const step = container.querySelector(`[data-roadmap-step="gear:${NECK}"]`);
        expect(step.textContent).toContain('cost 10.0M');
        expect(step.textContent).toContain('today');
        expect(step.textContent).toContain('Earns back its price before the plan ends.');
        expect(text()).toContain('Buy next');
        expect(text()).toContain('Every order of the 1 choices was checked.');
        expect(text()).toContain('Gear with no bid counts as 0.');
        expect(text()).toContain('there are fewer than 5 days of net worth history');
        expect(text()).toContain('Only milking, foraging and woodcutting are planned');
        const card = step.textContent;
        expect(card).not.toContain('not measured');
        expect(text().match(/not measured/g)).toHaveLength(1);
        expect(text()).toContain('How often some of what would be bought trades was not measured.');
        expect(text()).not.toContain('could not be drawn');
        const chart = container.querySelector('[data-roadmap-chart] svg');
        expect(chart.querySelectorAll('polygon')).toHaveLength(1);
        expect(chart.querySelector('[data-roadmap-zero]')).not.toBeNull();
        expect(text()).toContain('Ahead of carrying on');
        expect(text()).toContain('At your prices ahead from day ');
        // The band dips under the zero line while the purchase is not yet paid for
        const zeroAt = Number(chart.querySelector('[data-roadmap-zero]').getAttribute('y1'));
        const [, firstY] = chart.querySelector('polyline').getAttribute('points').split(' ')[0].split(',');
        expect(Number(firstY)).toBeGreaterThan(zeroAt);
        expect(text()).toContain('With the plan: ');
        expect(text()).toContain('Carrying on as now: +720.0M');
    });

    test('a fresh plan is not old, nor is one after prices move that leave its figures alone', async () => {
        vi.useFakeTimers();
        let perHour = 1;
        const game = simple();
        world.game = {
            ...game,
            rates: (...args) => game.rates(...args).map((row) => ({ ...row, goldPerHour: row.goldPerHour * perHour })),
        };
        const offered = vi.spyOn(world.game, 'purchases');
        view = createRoadmapView(container);
        await vi.advanceTimersByTimeAsync(10);
        press('Plan');
        await vi.advanceTimersByTimeAsync(2000);
        expect(text()).toContain('Buy next');

        offered.mockClear();
        world.prices = 'a new file with the same prices';
        await vi.advanceTimersByTimeAsync(20_000);
        expect(text()).not.toContain('have changed since this plan');
        // Worked out once for the change, not at every look
        expect(offered).toHaveBeenCalledTimes(1);

        perHour = 2;
        world.prices = 'tomorrow';
        await vi.advanceTimersByTimeAsync(5000);
        expect(text()).toContain('have changed since this plan');
    });

    test('prices that move during a run start it again, and it says so', async () => {
        const game = simple();
        let calls = 0;
        const said = [];
        let perHour = 1;
        world.game = {
            ...game,
            rates: (...args) => game.rates(...args).map((row) => ({ ...row, goldPerHour: row.goldPerHour * perHour })),
            purchases: (...args) => {
                said.push(text());
                // The second reading is the plan's own: the first is what the run compares against
                if (++calls === 2) {
                    perHour = 2;
                    world.prices = 'moved';
                }
                return game.purchases(...args);
            },
        };
        await open();
        await plan();
        expect(said.some((shown) => shown.includes('Prices changed, starting again.'))).toBe(true);
        expect(text()).toContain('Buy next');
    });

    test('gear bought since makes it old, though nothing is put on', async () => {
        vi.useFakeTimers();
        view = createRoadmapView(container);
        await vi.advanceTimersByTimeAsync(10);
        press('Plan');
        await vi.advanceTimersByTimeAsync(1000);
        dataManager.getInventory.mockReturnValue([{ itemHrid: `/items/${NECK}`, count: 1 }]);
        await vi.advanceTimersByTimeAsync(5000);
        expect(text()).toContain('have changed since this plan');
    });

    test('a running buff that ends is named', async () => {
        const base = account();
        world.state = account({
            ambient: {
                ...base.ambient,
                expiring: [
                    {
                        what: 'Seal of Efficiency',
                        endsAt: base.takenAt + 6 * 3_600_000,
                        actionTypes: [MILKING],
                        buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }],
                    },
                ],
            },
        });
        await open();
        await plan();
        expect(text()).toContain('The figures count Seal of Efficiency');
    });

    test('everything that was left out has its sentence', async () => {
        const base = account();
        world.state = account({
            ambient: {
                ...base.ambient,
                expiring: [{ what: 'Seal of Wisdom', endsAt: null, actionTypes: [MILKING], buffs: [] }],
            },
        });
        world.game = simple({
            rate: { countsUpgradeCrafts: true },
            notCounted: () => [
                { kind: 'belt' },
                { kind: 'skill', actionType: '/action_types/alchemy' },
                { kind: 'missing', actionType: MILKING, itemHrid: '/items/rainbow_brush', enhancementLevel: 3 },
                { kind: 'missingDrink', actionType: MILKING, itemHrid: '/items/gathering_tea' },
            ],
        });
        await open();
        await plan();
        expect(text()).toContain('No belt is suggested');
        expect(text()).toContain('Alchemy is not planned yet.');
        expect(text()).toMatch(/Your Milking loadout names Rainbow Brush \+3, which you do not have\./);
        expect(text()).toContain('Out of stock for Milking: Gathering tea.');
        expect(text()).toContain('upgrade crafts of other skills');
        expect(text()).toContain('Seal of Wisdom, whose end is not stated');
        expect(text()).toContain('Gear counts at what buyers bid now');
    });

    test('what hardly trades, and a skill left out for that reason, are named', async () => {
        const game = simple();
        const eggs = { actionHrid: '/actions/milking/egg', known: false, unpriced: [], unsold: ['/items/egg'] };
        world.game = simple({
            rates: (...args) => [...game.rates(...args), eggs],
            notCounted: () => [{ kind: 'skill', actionType: '/action_types/cooking', why: 'sales' }],
        });
        await open();
        await plan();
        expect(text()).toContain('Milking: some actions are left out, as what they make hardly trades: Egg (Egg).');
        expect(text()).toContain('Cooking is not planned: what it can really sell is not known.');
    });

    test('a piece is said to barely trade only from a measured volume', async () => {
        world.volumes[`/items/${NECK}`] = { known: true, unitsPerDay: 50 };
        await open();
        await plan();
        expect(text()).not.toContain('not measured');
        expect(text()).not.toContain('Barely trades');
    });

    test('with an income that varies, "ahead" covers the incomes and the overlap is not blamed on prices', async () => {
        let total = 0;
        world.points = [0, 30, 80, 110, 190, 215].map((gain, i) => {
            total = 1e9 + gain * M + i * 24 * M;
            return { t: Date.now() - (5 - i) * 86_400_000 - 1000, total };
        });
        await open();
        await plan();
        expect(text()).toContain('Ahead under every set of prices and level of other income tried.');
        expect(text()).not.toContain('bands overlap');
        expect(text()).toContain('sales 15% lower. Each also with less and more other income.');
    });

    const reasons = [
        ['off', () => (world.settings.networth_historyChart = false), 'net worth history is turned off'],
        ['not loaded', () => (world.points = []), 'net worth history has not loaded yet'],
        ['short', () => {}, 'there are fewer than 5 days of net worth history'],
    ];
    test.each(reasons)('no other income, history %s', async (_name, arrange, why) => {
        arrange();
        await open();
        await plan();
        expect(text()).toContain(`No other income counted, because ${why}. You can type it above.`);
    });

    test('what a step sells, keeps, uses and waits for', async () => {
        const state = account();
        state.items.push({ itemHrid: '/items/holy_milk', enhancementLevel: 0, count: 5 });
        world.state = state;
        const milking = state.skills['/skills/milking'].experience;
        const brush = gearPurchase('rainbow_brush', 'milking_tool', 3 * M);
        brush.cost.lines[0].thin = true;
        brush.cost.lines.push({ itemHrid: '/items/holy_milk', count: 2, unitPrice: 1000, side: 'market' });
        brush.cost.coins += 2000;
        brush.replaces = [{ itemHrid: '/items/crimson_brush', enhancementLevel: 0, sellPrice: M }];
        brush.requires = [{ skillHrid: '/skills/milking', level: 56 }];
        const offers = [neck(3 * M), gearPurchase('earrings_of_gathering', 'earrings', 3 * M), brush];
        world.game = gameOf({
            offers,
            adds: { [NECK]: 0.2, earrings_of_gathering: 0.2, rainbow_brush: 0.4 },
            sells: { crimson_brush: M },
            rate: { xpPerHour: 1000 },
            levelXp: Array.from({ length: 100 }, (_, level) => (level <= 55 ? 0 : milking + (level - 55) * 48_000)),
        });
        await open();
        await plan();
        const card = container.querySelector('[data-roadmap-step="gear:rainbow_brush"]').textContent;
        expect(card).toContain('Barely trades: the price may jump.');
        // What the market asks first, then what is left after the old one is sold
        expect(card).toContain('cost 3.0M (2.0M after selling your Crimson Brush)');
        expect(card).toContain('Counts selling your Crimson Brush (');
        expect(card).toContain('Uses what you hold: 2 Holy milk.');
        expect(card).toContain('Waits for Milking 56.');
        expect(text()).not.toContain('could not be drawn');
    });

    test('pieces that may be bought in either order stand together', async () => {
        const offers = [neck(3 * M), ...['earrings', 'ring'].map((slot) => gearPurchase(slot, slot, 3 * M))];
        world.game = gameOf({ offers, adds: { [NECK]: 0.2, earrings: 0.2, ring: 0.2 } });
        await open();
        await plan();
        expect(text()).toContain('Then, in any order');
        expect(text()).not.toContain('could not be drawn');
    });

    describe('"Then" holds only what gains in every case tried', () => {
        const piece = (slot, overrides) => gearPurchase(slot, slot, 3 * M, overrides);
        // The ring gains 1.4M at today's prices less what a sale costs, and loses when sales bring 15% less
        const ring = gearPurchase('ring', 'ring', 10 * M);
        const boots = piece('boots', { after: 'gear:ring' });
        const adds = { [NECK]: 0.2, earrings: 0.2, charm: 0.2, ring: 0.002, boots: 0.2 };
        const sure = [neck(3 * M), piece('earrings'), piece('charm')];
        const THEN = 'Then, in any order';
        const LATER = 'Later, if prices hold';
        /** The steps under each heading, in the order drawn */
        const groups = () => {
            const found = {};
            let title = null;
            for (const node of container.querySelectorAll('*')) {
                if (!node.children.length && ['Buy next', THEN, 'Then', LATER].includes(node.textContent)) {
                    title = node.textContent;
                    found[title] = [];
                } else if (node.dataset.roadmapStep) found[title].push(node.dataset.roadmapStep);
            }
            return found;
        };
        const planOf = async (offers, { coins = 200 * M, ...game } = {}) => {
            world.pricings = [{ id: 'player' }, { id: 'worse', saleCut: 0.15 }];
            world.state = account({ coins });
            world.game = gameOf({ offers, adds, ...game });
            view?.destroy();
            await open();
            await plan();
            expect(text()).toMatch(/By day 30 the plan ends .* ahead of carrying on/);
            expect(text()).not.toContain('could not be drawn');
            return groups();
        };
        const note = 'their order changes the result by 1% at most';
        const closeCall = 'Close call: under some prices or incomes it brings back less than it costs.';
        const card = (id) => container.querySelector(`[data-roadmap-step="${id}"]`).textContent;

        test('a close one stands under "Later" though its order is tied', async () => {
            const found = await planOf([...sure, ring]);
            expect(found[THEN]).toHaveLength(2);
            expect(found[LATER]).toEqual(['gear:ring']);
            expect(card('gear:ring')).toContain(closeCall);
            expect(text().split(note)).toHaveLength(2);
        });

        test('a sure one that depends on it goes with it', async () => {
            const found = await planOf([...sure, ring, boots]);
            expect(found[THEN]).toHaveLength(2);
            expect(found[LATER]).toEqual(['gear:ring', 'gear:boots']);
            expect(card('gear:boots')).not.toContain('Close call');
        });

        test('one sure step alone stands under "Then", with no word on order or on prices holding', async () => {
            const found = await planOf([neck(3 * M), piece('earrings'), ring]);
            expect(found).toEqual({
                'Buy next': [expect.any(String)],
                Then: [expect.any(String)],
                [LATER]: ['gear:ring'],
            });
            expect(card(found.Then[0])).not.toContain('Close call');
            expect(text()).not.toContain('in any order');
            expect(text()).not.toContain(note);
            // And no "Later" when nothing can lose
            expect(Object.keys(await planOf([neck(3 * M), piece('earrings')]))).toEqual(['Buy next', 'Then']);
        });

        test('sure steps whose order matters stand under "Then" in that order', async () => {
            // One after the other is saved for: what earns the most for its price comes first
            const dear = (slot, coins) => gearPurchase(slot, slot, coins * M);
            const offers = [dear('charm', 120), dear('earrings', 60), neck(3 * M), ring];
            const found = await planOf(offers, {
                adds: { [NECK]: 0.5, earrings: 0.6, charm: 0.5, ring: 0.002 },
                sells: { earrings: 58 * M, charm: 116 * M, ring: 10 * M },
                coins: 3 * M,
            });
            expect(found['Buy next']).toEqual([`gear:${NECK}`]);
            expect(found[THEN]).toBeUndefined();
            expect(found.Then).toEqual(['gear:earrings', 'gear:charm']);
            expect(found[LATER]).toEqual(['gear:ring']);
            expect(text()).not.toContain(note);
        });

        test('a sure one that has to come after a close one stays behind it', async () => {
            // The cheap ring is worn until the dear one can be paid for. Bought after it, it would never be worn
            const cheap = gearPurchase('ring', 'ring', 3 * M);
            const better = gearPurchase('ring_of_gathering', 'ring', 60 * M, {
                replaces: [{ itemHrid: '/items/ring', enhancementLevel: 0, sellPrice: 2.9 * M }],
            });
            const found = await planOf([neck(3 * M), cheap, better], {
                adds: { [NECK]: 0.2, ring: 0.007, ring_of_gathering: 0.3 },
                sells: { ring: 2.9 * M, ring_of_gathering: 55 * M },
                coins: 6 * M,
            });
            expect(card('gear:ring')).toContain('Close call');
            expect(card('gear:ring_of_gathering')).not.toContain('Close call');
            expect(found[LATER]).toEqual(['gear:ring', 'gear:ring_of_gathering']);
        });

        test('with nothing left in it, its heading and its note go', async () => {
            const found = await planOf([neck(3 * M), ring, boots]);
            expect(Object.keys(found)).toEqual(['Buy next', LATER]);
            expect(found[LATER]).toEqual(['gear:ring', 'gear:boots']);
            expect(text()).not.toContain(note);
        });

        test('a room that ends with fewer coins in one case is a close call, though net worth grows', async () => {
            const room = {
                id: 'room:dairy_barn:2',
                kind: 'room',
                roomHrid: '/house_rooms/dairy_barn',
                toLevel: 2,
                requires: [],
                after: null,
                cost: { coins: 7 * M, known: true, lines: [{ itemHrid: '/items/coin', count: 7 * M, unitPrice: 1 }] },
            };
            // 7.2M earned at today's prices and 6.1M at the worse ones
            const found = await planOf([...sure, room], { roomAdds: 0.01 });
            expect(found[THEN]).toHaveLength(2);
            expect(found[LATER]).toEqual([room.id]);
            expect(card(room.id)).toContain(closeCall);
        });
    });

    test('a piece that loses money under one set of prices is a close call', async () => {
        world.pricings = [{ id: 'player' }, { id: 'dear', gearPrice: () => 300 * M }];
        await open();
        await plan();
        expect(text()).toContain('under some prices or incomes it brings back less than it costs');
    });

    test('a step that brings in more than its price still says the price first', async () => {
        const brush = gearPurchase('rainbow_brush', 'milking_tool', 3 * M);
        brush.replaces = [{ itemHrid: '/items/crimson_brush', enhancementLevel: 0, sellPrice: 10 * M }];
        world.game = gameOf({ offers: [brush], adds: { rainbow_brush: 0.4 }, sells: { crimson_brush: 10 * M } });
        await open();
        await plan();
        expect(text()).toMatch(/cost 3\.0M \(brings in [\d.]+M after selling your Crimson Brush\)/);
    });

    test('too many choices to try every order is said in plain words', async () => {
        const offers = Array.from({ length: 9 }, (_, i) => gearPurchase(`piece_${i}`, `slot_${i}`, 3 * M));
        const adds = Object.fromEntries(offers.map((_, i) => [`piece_${i}`, 0.05]));
        world.game = gameOf({ offers, adds });
        await open();
        await plan();
        expect(text()).toContain(
            '9 things could be bought, too many to try in every order, so a better order may exist.'
        );
    });

    const sizes = [
        ['a mouse', false, '24px'],
        ['a finger', true, '32px'],
    ];
    test.each(sizes)('every button is tall enough for %s', async (_name, coarse, height) => {
        vi.stubGlobal('matchMedia', (query) => ({ matches: coarse && query.includes('coarse') }));
        const seen = new Map();
        const look = () => {
            for (const node of container.querySelectorAll('button')) seen.set(node.textContent, node.style.minHeight);
        };
        await open();
        await plan();
        look();
        press("Don't suggest this");
        await vi.waitFor(() => expect(text()).toContain('Suggest again'));
        look();
        press('Change');
        look();
        press('Edit');
        look();
        for (const label of ['Plan again', 'Change', 'Edit', 'Save income', "Don't suggest this", 'Suggest again']) {
            expect([label, seen.get(label)]).toEqual([label, height]);
        }
        expect([...seen.values()].every((value) => value === height)).toBe(true);
        vi.unstubAllGlobals();
    });

    test('a replaced piece that is not sold says why', async () => {
        const brush = gearPurchase('rainbow_brush', 'milking_tool', 3 * M);
        brush.replaces = [{ itemHrid: '/items/crimson_brush', enhancementLevel: 0, sellPrice: null }];
        world.game = gameOf({ offers: [brush], adds: { rainbow_brush: 0.4 }, sells: { crimson_brush: null } });
        await open();
        await plan();
        expect(text()).toContain('Keeps Crimson Brush: nobody bids on it.');
    });

    test('a skill with no known income is named with what has no price', async () => {
        const FORAGING = '/action_types/foraging';
        world.state = structuredClone({ ...buildHardAccounts().sharedEarrings, characterId: world.id });
        world.records[KEY] = record({ shares: { value: { [MILKING]: 0.5, [FORAGING]: 0.5 }, at: 1 } });
        const game = simple();
        world.game = {
            ...game,
            rates: (state, actionType) =>
                actionType === FORAGING
                    ? [
                          {
                              actionHrid: '/actions/foraging/egg',
                              known: false,
                              unpriced: ['/items/egg'],
                              goldPerHour: null,
                          },
                      ]
                    : game.rates(state, actionType),
        };
        await open();
        await plan();
        expect(text()).toMatch(/Foraging: income unknown \(no price for Egg\), so nothing for it is planned\./);
    });

    test('what has no price is listed as not planned, never at 0', async () => {
        const unpriced = gearPurchase('earrings_of_gathering', 'earrings', 0, {
            cost: { coins: null, known: false, lines: [] },
        });
        world.game = simple({ offers: [neck(), unpriced] });
        await open();
        await plan();
        expect(text()).toContain('Could not price, so not planned: ');
        expect(text()).toMatch(/Could not price, so not planned: [^.]*Earrings Of Gathering/i);
        expect(container.querySelector('[data-roadmap-step="gear:earrings_of_gathering"]')).toBeNull();
    });

    test('gear nobody bids on is said to count as nothing', async () => {
        world.game = simple({ adds: { [NECK]: 0.5 }, sells: { [NECK]: null } });
        await open();
        await plan();
        expect(text()).toContain('counted as 0 there');
    });

    test('figures up to 10^13 and a very long name are written out and wrap', async () => {
        const long = 'Necklace of '.repeat(20);
        dataManager.getInitClientData.mockReturnValue({
            ...ACCOUNT_CLIENT_DATA,
            itemDetailMap: {
                ...ACCOUNT_CLIENT_DATA.itemDetailMap,
                [`/items/${NECK}`]: { ...ACCOUNT_CLIENT_DATA.itemDetailMap[`/items/${NECK}`], name: long },
            },
        });
        world.state = account({ coins: 1e13 });
        world.game = gameOf({ offers: [neck(1e13)], adds: { [NECK]: 1e7 }, sells: { [NECK]: 9e12 } });
        await open();
        await plan();
        const step = container.querySelector(`[data-roadmap-step="gear:${NECK}"]`);
        expect(step.textContent).toContain('cost 10.0T');
        expect(step.textContent).toContain(long);
        expect(step.querySelector('span').style.overflowWrap).toBe('anywhere');
        expect(text()).not.toMatch(/NaN|Infinity|undefined|null/);
    });
});

describe('every ending has its words', () => {
    const endings = [
        ['nothing to buy', () => ({ offers: [] }), 'There is nothing to buy for these skills'],
        [
            'purchases unpriced',
            () => ({ offers: [neck(0, { cost: { coins: null, known: false, lines: [] } })] }),
            'none of it has a price',
        ],
        ['out of reach', () => ({ offers: [neck(1e12)] }), '1 wait for coins'],
        ['rates unpriced', () => ({ offers: [neck()], rate: { known: false, goldPerHour: null } }), 'known income'],
        [
            'skills not planned',
            () => ({ offers: [neck()], plans: () => false }),
            'None of the skills chosen is planned. The roadmap plans milking, foraging and woodcutting.',
        ],
        [
            'changed',
            () => ({
                offers: [neck()],
                inputs: (() => {
                    let calls = 0;
                    return () => String(calls++);
                })(),
            }),
            'the result was thrown away',
        ],
        [
            'a failure',
            () => ({
                offers: [neck()],
                purchases: () => {
                    throw new Error('boom');
                },
            }),
            'Planning failed',
        ],
    ];
    test.each(endings)('%s', async (_name, game, words) => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        world.game = gameOf(game());
        await open();
        await plan();
        expect(text()).toContain(words);
        expect(text()).toContain('Plan again');
    });

    test('no clear gain: compared, and nothing advised', async () => {
        // Under the second set of prices the piece costs more than it can ever bring
        world.pricings = [{ id: 'player' }, { id: 'worse', gearPrice: () => 1e12 }];
        await open();
        await plan();
        expect(text()).toContain('No clear gain in 30 days.');
        expect(text()).toContain('Nothing yet. In some of the cases tried the plan ends no better than carrying on.');
        expect(text()).toContain('Compared, not advised');
        expect(text()).toContain('Earns back its price at your prices, but not in every case tried.');
        // Never bought under the second prices: what is not known there is said, not counted as 0
        const cost = container.querySelector(`[data-roadmap-step="gear:${NECK}"] [title]`);
        expect(cost.textContent).toBe('cost 10.0M');
        expect(cost.title).toBe(
            'After any sale, across the prices tried: about 10.0M (unknown in some of the cases tried).'
        );
        expect(text()).toContain('Close call: under some prices or incomes you never get to it.');
        expect(text()).not.toContain('Then, in any order');
    });

    const barn = (coins, overrides = {}) => ({
        id: 'room:dairy_barn:2',
        kind: 'room',
        roomHrid: '/house_rooms/dairy_barn',
        toLevel: 2,
        requires: [],
        after: null,
        cost: { coins, known: true, lines: [{ itemHrid: '/items/coin', count: coins, unitPrice: 1 }] },
        ...overrides,
    });
    const greens = () =>
        [...container.querySelectorAll('*')].filter((node) =>
            [node.style.color, node.style.borderLeft].some((value) => value.includes('#4ade80'))
        );
    const unpaid = () => [...container.querySelectorAll('[data-roadmap-unpaid]')].map((node) => node.textContent);

    test('nothing pays back: said as that with what each room is short by, and nothing in green', async () => {
        world.game = gameOf({ offers: [barn(5 * M)], roomAdds: 0.001 });
        await open();
        await plan();
        expect(text()).toContain('Nothing on offer earns back its price in 30 days. Carrying on is the plan.');
        expect(text()).toContain('Would not earn back its price in 30 days');
        expect(unpaid()).toEqual(['Dairy barn level 2: cost 5.0M, short by about 4.3M.']);
        expect(text()).not.toContain('Buy next');
        expect(text()).toContain('Carrying on as now');
        expect(greens()).toHaveLength(0);
        expect(text()).not.toContain('could not be drawn');
    });

    test('in a plan that pays, the rooms that do not are apart from it, and the headline is without them', async () => {
        await open();
        await plan();
        const headline = () => text().match(/By day 30 the plan ends [^.]*\.[^.]*\./)[0];
        const before = headline();
        const room = 'gear:' + NECK;
        const third = barn(200 * M, { id: 'room:dairy_barn:3', toLevel: 3, after: 'room:dairy_barn:2' });
        world.state = account({ coins: 400 * M });
        world.game = gameOf({ offers: [neck(), barn(100 * M), third], adds: { [NECK]: 0.1 }, roomAdds: 0.001 });
        await plan();
        expect(headline()).toBe(before);
        expect([...container.querySelectorAll('[data-roadmap-step]')].map((n) => n.dataset.roadmapStep)).toEqual([
            room,
        ]);
        expect(unpaid()).toEqual([
            'Dairy barn level 2: cost 100.0M, short by about 99.3M.',
            'Dairy barn level 3: cost 200.0M, short by about 199.3M.',
        ]);
        for (const node of greens()) expect(node.closest('[data-roadmap-unpaid]')).toBeNull();
        // Nothing to list, no heading
        world.game = simple();
        await plan();
        expect(text()).not.toContain('Would not earn back');
        expect(text()).not.toContain('could not be drawn');
    });

    test('a buff that ends counts in the headline, and is said to have been tried', async () => {
        const seal = (hours) => ({
            what: 'Seal of Efficiency',
            endsAt: world.state.takenAt + hours * 3_600_000,
            actionTypes: [MILKING],
            buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.3 }],
        });
        const running = (...expiring) => {
            const { ambient } = account();
            world.state = account({ coins: 100 * M, ambient: { ...ambient, expiring } });
        };
        // 72M earned at today's pace and 55.4M without the buff, for 60M
        world.game = simple({ offers: [neck(60 * M)], sells: { [NECK]: 0 } });
        running(seal(1));
        await open();
        await plan();
        expect(text()).toContain('No clear gain in 30 days.');
        expect(text()).toContain('across every set of prices tried, and with the running buffs ending.');
        expect(text()).toContain('Nothing yet. In some of the cases tried the plan ends no better than carrying on.');
        expect(text()).toContain('Close call: not worth it once a running buff has ended.');
        expect(text()).toContain('Earns back its price at your prices, but not in every case tried.');
        expect(text()).toContain('And each of those with the running buffs ending.');
        expect(greens()).toHaveLength(0);
        world.state = account({ coins: 100 * M });
        await plan();
        expect(text()).toContain('By day 30 the plan ends +12.0M ahead of carrying on.');
        expect(text()).not.toContain('running buffs ending');
        expect(text()).not.toContain('could not be drawn');
    });

    describe('a running buff whose effect cannot be worked out', () => {
        const PROCESSING = '/buff_types/processing';
        const COOKING = '/action_types/cooking';
        const scroll = (hours, actionTypes, typeHrid = PROCESSING) => ({
            what: typeHrid === PROCESSING ? 'Scroll Of Processing' : 'Scroll Of Efficiency',
            endsAt: Date.now() + hours * 3_600_000,
            actionTypes,
            buffs: [{ typeHrid, flatBoost: 0.1 }],
        });
        const planWith = async (...expiring) => {
            const { ambient, kits } = account();
            world.state = account({
                takenAt: Date.now(),
                ambient: { ...ambient, expiring },
                kits: { ...kits, [COOKING]: kits[MILKING] },
                schedule: { shares: { [MILKING]: 0.9, [COOKING]: 0.1 } },
            });
            world.records[KEY] = record({ shares: { value: { [MILKING]: 0.9, [COOKING]: 0.1 }, at: 1 } });
            if (!view) await open();
            await plan();
            expect(text()).not.toContain('could not be drawn');
        };
        const FIGURES = /[+-][\d.]+[KM] by day 30/;
        const untried = 'what the plan is worth without it could not be tried';
        const isGreen = () => {
            expect(text()).toMatch(/By day 30 the plan ends \+[\d.]+M ahead of carrying on\./);
            expect(text()).not.toContain(untried);
            expect(text()).not.toContain('Scroll Of Processing');
            expect(text()).not.toContain('effect cannot be worked out');
            expect(container.querySelector(`[data-roadmap-step="gear:${NECK}"]`).style.borderLeft).toContain('#4ade80');
        };
        beforeEach(() => {
            world.game = simple({ plans: (actionType) => actionType === MILKING });
        });

        test('on a planned skill: the figures stay, in no green and not as "ahead", and the buff is named', async () => {
            await planWith(scroll(6, [MILKING]));
            expect(text()).toMatch(FIGURES);
            expect(text()).toContain(`Counts Scroll Of Processing, which ends in 6 h; ${untried}.`);
            expect(text()).toContain(`Nothing yet. A running buff ends, and ${untried}.`);
            expect(text()).not.toMatch(/ahead of carrying on|Ahead under|No clear gain/);
            expect(greens()).toHaveLength(0);
            // One whose effect is known is tried, and the sentence stays about the other
            await planWith(scroll(6, [MILKING]), scroll(5, [MILKING], '/buff_types/efficiency'));
            expect(text()).toContain('and with the other running buffs ending');
            expect(text()).toContain(`Counts Scroll Of Processing, which ends in 6 h; ${untried}.`);
            expect(text()).not.toContain('Counts Scroll Of Efficiency');
            expect(greens()).toHaveLength(0);
            // On every skill
            await planWith(scroll(6, null));
            expect(text()).toContain(`Counts Scroll Of Processing, which ends in 6 h; ${untried}.`);
            expect(greens()).toHaveLength(0);
        });

        test('on a scheduled skill that is not planned: nothing changes', async () => {
            await planWith(scroll(6, [COOKING]));
            isGreen();
        });

        test('that outlasts the plan: nothing changes, and one that just does not is named', async () => {
            await planWith(scroll(31 * 24, [MILKING]));
            isGreen();
            await planWith(scroll(29 * 24, [MILKING]));
            expect(text()).toContain(`Counts Scroll Of Processing, which ends in 29 days; ${untried}.`);
            expect(greens()).toHaveLength(0);
        });
    });

    test('a room that pays only at your prices: no clear gain, and what the plan is without it', async () => {
        world.pricings = [{ id: 'player' }, { id: 'worse', saleCut: 0.15 }];
        world.state = account({ coins: 100 * M });
        world.game = gameOf({ offers: [barn(70 * M)], roomAdds: 0.1 });
        await open();
        await plan();
        expect(text()).toContain('No clear gain in 30 days.');
        expect(text()).toContain('Leaving out what goes into house rooms, which cannot be sold: -8.8M to +2.0M.');
        expect(greens()).toHaveLength(0);
        expect(text()).not.toContain('could not be drawn');
    });

    test('a first step that pays only with the next one is not "Buy next"', async () => {
        const third = barn(2 * M, { id: 'room:dairy_barn:3', toLevel: 3, after: 'room:dairy_barn:2' });
        world.state = account({ coins: 100 * M });
        world.game = gameOf({ offers: [barn(15 * M), third], roomAdds: 0.02 });
        await open();
        await plan();
        expect(text()).toContain('Nothing yet. The first step pays only together with one after it.');
        expect(text()).not.toContain('could not be drawn');
    });

    test('a plan that pays is green', async () => {
        await open();
        await plan();
        const head = [...container.querySelectorAll('div')].find((node) => node.textContent.startsWith('By day 30'));
        expect(head.style.color).toBe('#4ade80');
    });

    test('an Iron Cow is told why nothing is planned', async () => {
        world.state = account({ gameMode: 'ironcow' });
        await open();
        await plan();
        expect(text()).toContain(
            'The roadmap does not plan for an Iron Cow: it has no market, so what you gather never turns into coins.'
        );
        expect(text()).not.toContain('How sure');
    });

    test('nothing worth buying', async () => {
        world.game = gameOf({ offers: [neck()], sells: { [NECK]: null } });
        await open();
        await plan();
        expect(text()).toContain('Carrying on is the plan.');
    });

    test('no schedule', async () => {
        world.records[KEY] = record({ shares: { value: null, at: 0 } });
        await open();
        await plan();
        expect(text()).toContain(
            'Nothing to plan. Put milking, foraging or woodcutting in your action queue, or choose one above, then plan.'
        );
    });

    test('a character that is not loaded', async () => {
        world.state = null;
        await open();
        await plan();
        expect(text()).toContain('not fully loaded yet');
    });
});

describe('leaving a run', () => {
    test('Stop says so, and the dropped run never draws', async () => {
        const release = hold();
        await open();
        press('Plan');
        await settle();
        expect(text()).toContain('Planning…');
        press('Stop');
        expect(text()).toContain('Stopped. Nothing was drawn.');
        release();
        await settle();
        expect(text()).toContain('Stopped. Nothing was drawn.');
        expect(container.querySelector('[data-roadmap-step]')).toBeNull();
    });

    test('Stop reaches the planner itself', async () => {
        let asked = 0;
        world.pricings = [{ id: 'player' }, { id: 'second' }];
        const game = simple({
            purchases: () => {
                // The press lands while the planner is working
                if (!asked++) queueMicrotask(() => press('Stop'));
                return [neck()];
            },
            rates: (...args) => {
                const until = performance.now() + 15;
                while (performance.now() < until);
                return simple().rates(...args);
            },
        });
        world.game = game;
        await open();
        press('Plan');
        await vi.waitFor(() => expect(text()).toContain('Stopped.'));
        // Long enough for a planner that was not told to stop to open the next set of prices
        await new Promise((resolve) => setTimeout(resolve, 500));
        // The basis reads the offers once a set of prices, the plan once for the first: the second was never opened
        expect(asked).toBe(3);
        expect(container.querySelector('[data-roadmap-step]')).toBeNull();
    });

    test('a character switch in the middle draws nothing of the first', async () => {
        const release = hold();
        await open();
        press('Plan');
        await settle();
        world.id = 900002;
        release();
        await settle();
        expect(view.running).toBe(false);
        expect(container.querySelector('[data-roadmap-step]')).toBeNull();
        expect(text()).toContain('Plan the next 30 days');
    });

    test('a login again stops the run and clears the plan', async () => {
        await open();
        await plan();
        expect(container.querySelector('[data-roadmap-step]')).not.toBeNull();
        world.listeners.character_initialized();
        expect(container.querySelector('[data-roadmap-step]')).toBeNull();

        const release = hold();
        press('Plan');
        await settle();
        world.listeners.character_initialized();
        release();
        await settle();
        expect(view.running).toBe(false);
        expect(container.querySelector('[data-roadmap-step]')).toBeNull();
    });

    test('destroy empties the view, stops listening, and a late run draws nothing; a new view starts clean', async () => {
        const release = hold();
        await open();
        press('Plan');
        await settle();
        view.destroy();
        expect(world.listeners.character_initialized).toBeUndefined();
        release();
        await settle();
        expect(container.children).toHaveLength(0);

        world.ready = null;
        await open();
        expect(container.querySelector('[data-roadmap-step]')).toBeNull();
        await plan();
        expect(container.querySelector('[data-roadmap-step]')).not.toBeNull();
    });
});

describe('the saved choices', () => {
    test('a typed other income is saved and used, and clearing it goes back to the history', async () => {
        await open();
        press('Edit');
        const input = container.querySelector('[data-roadmap-income]');
        input.value = '1.2M';
        press('Save income');
        await vi.waitFor(() => expect(text()).toContain('1.2M a day (typed by you)'));
        expect(world.records[KEY].otherIncomePerDay.value).toBe(1_200_000);
        await plan();
        expect(text()).toContain('Other income: 1.2M a day, typed by you.');

        press('Edit');
        press('Use my history');
        await vi.waitFor(() => expect(text()).toContain('from your net worth history'));
        expect(world.records[KEY].otherIncomePerDay.value).toBeNull();
        expect(text()).toContain('You changed what goes into the plan.');
    });

    test('0 is a typed income of its own, and nonsense is refused', async () => {
        await open();
        press('Edit');
        container.querySelector('[data-roadmap-income]').value = 'lots';
        press('Save income');
        expect(text()).toContain('Type an amount');
        expect(world.records[KEY].otherIncomePerDay.value).toBeNull();
        container.querySelector('[data-roadmap-income]').value = '0';
        press('Save income');
        await vi.waitFor(() => expect(world.records[KEY].otherIncomePerDay.value).toBe(0));
    });

    test('Stop while the choices are first being read does not leave them unread', async () => {
        let release;
        world.readGate = new Promise((resolve) => (release = resolve));
        view = createRoadmapView(container);
        press('Plan');
        press('Stop');
        release();
        await vi.waitFor(() => expect(text()).toContain('Skills (your choice): Milking 100%'));
        expect(text()).not.toContain('Reading your choices');
    });

    test('a saved skill the roadmap no longer plans is marked, and the picker offers only the three', async () => {
        world.records[KEY] = record({ shares: { value: { '/action_types/cooking': 1 }, at: 1 } });
        await open();
        expect(text()).toContain('Cooking 100% (not planned)');
        press('Change');
        const offered = [...container.querySelectorAll('[data-roadmap-share]')].map(
            (node) => node.dataset.roadmapShare
        );
        expect(offered).toEqual([MILKING, '/action_types/foraging', '/action_types/woodcutting']);
    });

    test('a choice saved while a plan runs makes that plan old', async () => {
        const release = hold();
        await open();
        press('Plan');
        await settle();
        press('Edit');
        container.querySelector('[data-roadmap-income]').value = '5M';
        press('Save income');
        await vi.waitFor(() => expect(text()).toContain('typed by you'));
        release();
        await vi.waitFor(() => expect(view.running).toBe(false));
        expect(text()).toContain('You changed what goes into the plan.');
    });

    test('a save that does not reach storage is said', async () => {
        world.writeFails = true;
        await open();
        press('Edit');
        container.querySelector('[data-roadmap-income]').value = '5M';
        press('Save income');
        await vi.waitFor(() => expect(text()).toContain('could not be saved'));
    });

    test('a piece not to be suggested is left out of the next plan, and can be brought back', async () => {
        await open();
        await plan();
        press("Don't suggest this");
        await vi.waitFor(() => expect(text()).toContain('Never suggested, by your choice (1)'));
        expect(world.records[KEY].excluded[`gear:${NECK}`].x).toBe(true);
        press('Plan again');
        await vi.waitFor(() => expect(view.running).toBe(false));
        expect(container.querySelector('[data-roadmap-step]')).toBeNull();
        expect(text()).toContain('nothing to buy');

        press('Suggest again');
        await vi.waitFor(() => expect(world.records[KEY].excluded[`gear:${NECK}`].x).toBe(false));
        press('Plan again');
        await vi.waitFor(() => expect(container.querySelector('[data-roadmap-step]')).not.toBeNull());
    });

    test('picked skills are saved as shares, more than a day is refused', async () => {
        await open();
        press('Change');
        const share = (skill) => container.querySelector(`[data-roadmap-share="/action_types/${skill}"]`);
        share('milking').value = '80';
        share('foraging').value = '80';
        press('Save skills');
        expect(text()).toContain('100% at most together');
        share('foraging').value = '20';
        press('Save skills');
        await vi.waitFor(() => expect(text()).toContain('Milking 80%, Foraging 20%'));
        expect(world.records[KEY].shares.value).toEqual({ [MILKING]: 0.8, '/action_types/foraging': 0.2 });
        press('Change');
        press('Use my queue');
        await vi.waitFor(() => expect(text()).toContain('from your queue'));
    });
});
