/**
 * The roadmap's model on made-up accounts and a made-up game, small enough to walk every order.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import dataManager from '../../core/data-manager.js';
import {
    ACCOUNT_CLIENT_DATA,
    buildBenchAccounts,
    buildHardAccounts,
    LEVEL_XP,
} from '../../__fixtures__/account-states.js';
import { floorPriceAfterTax } from '../../utils/profit-constants.js';
import {
    betterRule,
    buy,
    createWorld,
    everyOrder,
    finish,
    payback,
    rateAt,
    rollout,
    runOrder,
    startRun,
    tidy,
    trailOf,
    valueOf,
    variantOf,
    whenBuyable,
} from './roadmap-model.js';

const item = (name) => `/items/${name}`;
const type = (name) => `/action_types/${name}`;
const at = (slot) => `/item_locations/${slot}`;
const MILKING = type('milking');
const FORAGING = type('foraging');

// --- A made-up game ------------------------------------------------------------------------------------------------

/** Total XP by level: the fixture's own totals, joined by even growth, and 10% more a level past the last */
const LEVELS = (() => {
    const known = Object.keys(LEVEL_XP).map(Number);
    const table = [0, 0];
    for (let level = 2; level <= 200; level++) {
        const above = known.find((mark) => mark >= level);
        const below = known.findLast((mark) => mark <= level);
        if (LEVEL_XP[level]) table[level] = LEVEL_XP[level];
        else if (!above) table[level] = Math.round(table[level - 1] * 1.1);
        else {
            const part = (level - below) / (above - below);
            table[level] = Math.round(LEVEL_XP[below] * (LEVEL_XP[above] / LEVEL_XP[below]) ** part);
        }
    }
    return table;
})();

/** `[level, gold an hour, XP an hour]` of the actions of every skill, before any bonus */
const ACTIONS = [
    [1, 40_000, 1_000],
    [10, 60_000, 2_000],
    [20, 90_000, 4_000],
    [35, 140_000, 8_000],
    [50, 220_000, 14_000],
    [65, 320_000, 22_000],
    [80, 450_000, 32_000],
    [95, 600_000, 45_000],
];
const TIERS = ['cheese', 'verdant', 'azure', 'burble', 'crimson', 'rainbow', 'holy', 'celestial'];
const TIER_LEVEL = [1, 10, 20, 35, 50, 65, 80, 90];
const TIER_SPEED = [0.15, 0.2, 0.3, 0.45, 0.6, 0.75, 0.9, 1.05];
const TIER_PRICE = [50_000, 300_000, 1_000_000, 4_000_000, 10_000_000, 25_000_000, 60_000_000, 150_000_000];
const TOOL_OF = { milking: 'brush', foraging: 'shears', woodcutting: 'hatchet' };
const ROOM_OF = { milking: 'dairy_barn', foraging: 'garden', woodcutting: 'log_shed' };

const GEAR = {
    earrings_of_gathering: { slot: 'earrings', gold: 0.02, price: 4_800_000 },
    necklace_of_speed: { slot: 'neck', gold: 0.03, xp: 0.03, price: 12_000_000 },
    basic_charm: { slot: 'charm', xp: 0.05, price: 4_000_000 },
};
for (const [skill, tool] of Object.entries(TOOL_OF)) {
    TIERS.forEach((tier, i) => {
        GEAR[`${tier}_${tool}`] = {
            slot: `${skill}_tool`,
            gold: TIER_SPEED[i],
            xp: TIER_SPEED[i],
            price: TIER_PRICE[i],
            requires: [{ skillHrid: `/skills/${skill}`, level: TIER_LEVEL[i] }],
        };
    });
}
const CLIENT = {
    ...ACCOUNT_CLIENT_DATA,
    itemDetailMap: {
        ...ACCOUNT_CLIENT_DATA.itemDetailMap,
        ...Object.fromEntries(
            Object.entries(GEAR).map(([name, { slot, requires = [] }]) => [
                item(name),
                {
                    hrid: item(name),
                    name,
                    isTradable: true,
                    equipmentDetail: { type: `/equipment_types/${slot}`, levelRequirements: requires },
                },
            ])
        ),
    },
};
/** Each enhancement level: a tenth more of the bonus, and half as dear again */
const enhanced = (enhancementLevel) => 1 + 0.1 * enhancementLevel;
const priceOf = ({ itemHrid, enhancementLevel = 0 }) => {
    const gear = GEAR[itemHrid.replace('/items/', '')];
    return gear ? Math.round(gear.price * 1.5 ** enhancementLevel) : null;
};

/** What the game pays: gear, room and levels above the action's own all add to one bonus */
function rates(state, actionType) {
    const skill = actionType.replace('/action_types/', '');
    const { level } = state.skills[`/skills/${skill}`];
    let gold = 0.015 * (state.houseRooms[`/house_rooms/${ROOM_OF[skill]}`] || 0);
    let xp = gold;
    for (const [slot, piece] of Object.entries(state.kits[actionType].equipment)) {
        if (slot.endsWith('_tool') && slot !== at(`${skill}_tool`)) continue;
        const gear = GEAR[piece.itemHrid.replace('/items/', '')];
        if (!gear) continue;
        gold += (gear.gold || 0) * enhanced(piece.enhancementLevel || 0);
        xp += (gear.xp || 0) * enhanced(piece.enhancementLevel || 0);
    }
    return ACTIONS.filter(([needed]) => level >= needed).map(([needed, goldBase, xpBase]) => ({
        actionHrid: `/actions/${skill}/${needed}`,
        requiredLevel: needed,
        goldPerHour: goldBase * (1 + gold + 0.01 * (level - needed)),
        xpPerHour: xpBase * (1 + xp + 0.01 * (level - needed)),
        known: true,
        unpriced: [],
        countsUpgradeCrafts: false,
    }));
}
/** A tenth under the ask */
const salePrice = (piece) => (priceOf(piece) === null ? null : priceOf(piece) * 0.9);
const adapters = { rates, salePrice, levelXp: LEVELS };
/** The same game with some fields of every rate set */
const ratesWith = (fields) => (state, actionType) => rates(state, actionType).map((row) => ({ ...row, ...fields }));
/** No level comes, so income stays as it is and the hours can be worked out by hand */
const levelless = { rates: ratesWith({ xpPerHour: 0 }) };

function gear(name, wearers = [MILKING], enhancementLevel = 0, overrides = {}) {
    const { slot, requires = [] } = GEAR[name];
    const piece = { itemHrid: item(name), enhancementLevel };
    const coins = priceOf(piece);
    return {
        id: `gear:${name}:${enhancementLevel}`,
        kind: 'gear',
        ...piece,
        slot: at(slot),
        wearers,
        requires,
        after: null,
        cost: { coins, known: true, lines: [{ ...piece, count: 1, unitPrice: coins, side: 'ask', thin: false }] },
        // Whatever it pushes out sells at its own sale price
        replaces: Object.keys(GEAR)
            .filter((other) => GEAR[other].slot === slot)
            .flatMap((other) =>
                [0, 1, 2, 3, 4, 5].map((level) => {
                    const old = { itemHrid: item(other), enhancementLevel: level };
                    return { ...old, sellPrice: salePrice(old) };
                })
            ),
        ...overrides,
    };
}
const room = (hrid, toLevel, coins) => ({
    id: `room:${hrid}:${toLevel}`,
    kind: 'room',
    roomHrid: `/house_rooms/${hrid}`,
    toLevel,
    requires: [],
    after: null,
    cost: { coins, known: true, lines: [{ itemHrid: item('coin'), count: coins, unitPrice: 1 }] },
});

const worldOf = (state, hours, options = {}, over = {}) =>
    createWorld(
        state,
        { ...adapters, ...over },
        { hours, actionTypes: Object.keys(state.schedule.shares), ...options }
    );
const endOf = (world, start, order) => valueOf(runOrder(world, start, order), start).netWorth;

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        Object.values(value).forEach(deepFreeze);
    }
    return value;
}
/** The milking account at level 55 with 2,500,000 coins and the best brush its level allows */
const milker = (overrides = {}) => deepFreeze({ ...buildBenchAccounts(0)[1], ...overrides });
const ids = (order) => order.map(({ id }) => id);

beforeEach(() => vi.spyOn(dataManager, 'getInitClientData').mockReturnValue(CLIENT));
afterEach(() => vi.restoreAllMocks());

// --- One walk ------------------------------------------------------------------------------------------------------

describe('a walk', () => {
    test('with nothing bought: levels come from XP, and pay moves to the best action of the new level', () => {
        const state = milker();
        const world = worldOf(state, 24 * 30);
        const start = startRun(world, state);
        // By hand, a level at a time
        let { level, experience: xp } = state.skills['/skills/milking'];
        let hours = 24 * 30;
        let coins = 0;
        while (hours > 0) {
            const best = rates({ ...state, skills: { '/skills/milking': { level } } }, MILKING).at(-1);
            const spent = Math.min(hours, (LEVELS[level + 1] - xp) / best.xpPerHour);
            coins += best.goldPerHour * spent;
            xp += best.xpPerHour * spent;
            hours -= spent;
            if (hours > 0) xp = LEVELS[++level];
        }
        const run = runOrder(world, start, []);
        expect(valueOf(run, start).netWorth).toBeCloseTo(coins, 0);
        expect(run.levels.get('/skills/milking').level).toBe(level);
        expect(level).toBeGreaterThan(65);
    });

    test('a purchase waits for its coins, then pays its own way, and counts at its sale price after tax', () => {
        const state = milker();
        const world = worldOf(state, 48, {}, levelless);
        const start = startRun(world, state);
        const run = runOrder(world, start, [gear('necklace_of_speed')]);
        const [bought] = run.bought;
        const before = rateAt(world, state, world.skills[0], 55).gold;
        const after = rateAt(world, run.account, world.skills[0], 55).gold;
        expect(after).toBeGreaterThan(before);
        expect(bought.netCost).toBe(12_000_000);
        expect(bought.at).toBeCloseTo((12_000_000 - state.coins) / before, 6);
        expect(run.coins).toBeCloseTo((48 - bought.at) * after, 0);
        expect(run.gear).toBe(floorPriceAfterTax(12_000_000 * 0.9));
    });

    test('the piece it replaces is sold, and what that one was worth is not counted as gained', () => {
        const state = milker({ coins: 100_000_000 });
        const world = worldOf(state, 24 * 3);
        const start = startRun(world, state);
        const run = runOrder(world, start, [gear('crimson_brush', [MILKING], 5)]);
        const old = floorPriceAfterTax(10_000_000 * 0.9);
        const fresh = floorPriceAfterTax(priceOf({ itemHrid: item('crimson_brush'), enhancementLevel: 5 }) * 0.9);
        expect(run.bought[0].sold).toEqual([{ itemHrid: item('crimson_brush'), enhancementLevel: 0, coins: old }]);
        // Net worth moves by the new piece less the old one: the coins for the old one are in `coins`
        expect(run.gear).toBe(fresh - old);
        expect(run.bought[0].netCost).toBe(priceOf({ itemHrid: item('crimson_brush'), enhancementLevel: 5 }) - old);
    });

    test('a room counts at what it cost, and `sellable` leaves it out', () => {
        const state = milker({ coins: 5_000_000 });
        const world = worldOf(state, 24);
        const start = startRun(world, state);
        const run = runOrder(world, start, [room('dairy_barn', 2, 3_600_000)]);
        const { netWorth, sellable } = valueOf(run, start);
        expect(netWorth - sellable).toBe(3_600_000);
    });

    test('a room level cannot come before the one under it', () => {
        const state = milker({ coins: 50_000_000 });
        const world = worldOf(state, 24);
        const start = startRun(world, state);
        const [two, three] = [room('dairy_barn', 2, 3_600_000), room('dairy_barn', 3, 11_000_000)];
        expect(ids(runOrder(world, start, [three, two]).bought)).toEqual([two.id]);
        expect(ids(runOrder(world, start, [two, three]).bought)).toEqual([two.id, three.id]);
    });

    test('one pair of earrings serves two skills and is paid once', () => {
        const state = deepFreeze({ ...buildHardAccounts().sharedEarrings, coins: 50_000_000 });
        const world = worldOf(state, 24);
        const start = startRun(world, state);
        const better = gear('earrings_of_gathering', [MILKING, FORAGING], 4);
        const run = runOrder(world, start, [better]);
        expect(run.bought).toHaveLength(1);
        expect(run.bought[0].sold).toHaveLength(1);
        for (const actionType of [MILKING, FORAGING]) {
            expect(run.account.kits[actionType].equipment[at('earrings')].enhancementLevel).toBe(4);
        }
    });

    test('held materials are used and not paid for, but what they were worth is not a gain', () => {
        const lines = [
            { itemHrid: item('coin'), count: 1_000_000, unitPrice: 1 },
            { itemHrid: item('milk'), count: 1_000, unitPrice: 40, side: 'ask' },
        ];
        const bill = { ...room('dairy_barn', 2, 0), cost: { coins: 1_040_000, known: true, lines } };
        const milk = { itemHrid: item('milk'), enhancementLevel: 0, count: 600 };
        const state = milker({ items: [...milker().items, milk] });
        const world = worldOf(
            state,
            24,
            {},
            { salePrice: (piece) => (piece.itemHrid === item('milk') ? 40 : salePrice(piece)) }
        );
        const start = startRun(world, state);
        const run = runOrder(world, start, [bill]);
        expect(run.bought[0].netCost).toBe(1_016_000);
        // 600 at 38 after tax left the bag, and are in the room now: no gain, no loss
        expect(run.gear).toBe(-600 * 38);
        expect(run.rooms).toBe(1_016_000 + 600 * 38);
    });

    test('a level-locked piece is bought once the level has come, not before', () => {
        const state = milker({ coins: 200_000_000 });
        const world = worldOf(state, 24 * 30);
        const start = startRun(world, state);
        const rainbow = gear('rainbow_brush');
        const trail = trailOf(world, start);
        const when = whenBuyable(world, trail, rainbow);
        expect(when.levels.get('/skills/milking').level).toBe(65);
        const celestial = { ...rainbow, id: 'x', requires: [{ skillHrid: '/skills/milking', level: 150 }] };
        expect(whenBuyable(world, trail, celestial)).toBeNull();
    });

    test('a requirement on the total level counts the levels gained on the way', () => {
        const state = milker({ coins: 200_000_000 });
        const total = state.skills['/skills/total_level'].level;
        const world = worldOf(state, 24 * 30);
        const start = startRun(world, state);
        const needy = gear('necklace_of_speed', [MILKING], 0, {
            requires: [{ skillHrid: '/skills/total_level', level: total + 5 }],
        });
        expect(whenBuyable(world, trailOf(world, start), needy).levels.get('/skills/milking').level).toBe(60);
    });

    test('a skill at a loss uses the coins up, stops, and does not take net worth below nothing', () => {
        const state = milker({ coins: 1_000_000 });
        const losing = ratesWith({ goldPerHour: -100_000, xpPerHour: 500 });
        const world = worldOf(state, 24, {}, { rates: losing });
        const start = startRun(world, state);
        const run = runOrder(world, start, []);
        expect(run.shortAt).toBeCloseTo(10, 6);
        expect(run.coins).toBe(0);
        expect(run.levels.get('/skills/milking').xp - LEVEL_XP[55]).toBeCloseTo(10 * 500, 6);
    });

    test('spending the coins to stop a loss sooner is not a gain', () => {
        const state = milker({ coins: 13_000_000 });
        const world = worldOf(state, 24 * 30, {}, { rates: ratesWith({ goldPerHour: -100_000, xpPerHour: 0 }) });
        const start = startRun(world, state);
        const necklace = gear('necklace_of_speed');
        const [stay, buys] = [[], [necklace]].map((order) => runOrder(world, start, order));
        // It holds more at the end, and only because the skill stood still for want of coins
        expect(buys.coins + buys.gear).toBeGreaterThan(stay.coins);
        expect(stay.unpaid).toBeCloseTo(100_000 * (720 - 130), 0);
        expect(valueOf(buys, start).netWorth).toBeLessThan(valueOf(stay, start).netWorth);
        expect(finish(betterRule(world, start, [necklace])).order).toEqual([]);
        expect(finish(everyOrder(world, start, [necklace])).order).toEqual([]);
    });

    test('other income pays for part of a skill at a loss once the coins are gone', () => {
        const state = milker({ coins: 0 });
        const losing = ratesWith({ goldPerHour: -100_000, xpPerHour: 500 });
        const world = worldOf(state, 10, { otherPerDay: 24 * 25_000 }, { rates: losing });
        const start = startRun(world, state);
        const run = runOrder(world, start, []);
        expect(run.coins).toBe(0);
        const gained = run.levels.get('/skills/milking').xp - LEVEL_XP[55];
        expect(gained).toBeCloseTo(10 * 0.25 * 500, 6);
    });

    test('a buff that ends takes its share off from that hour on', () => {
        const state = milker();
        const plain = worldOf(state, 4, {}, levelless);
        const start = startRun(plain, state);
        const cut = variantOf(plain, { cuts: [{ at: 1, actionTypes: [MILKING], gold: 0.5, xp: 1 }] });
        const other = variantOf(plain, { cuts: [{ at: 1, actionTypes: [FORAGING], gold: 0.5, xp: 1 }] });
        const gain = (world) => endOf(world, start, []);
        expect(gain(cut)).toBeCloseTo((gain(plain) * (1 + 3 * 0.5)) / 4, 0);
        expect(gain(other)).toBe(gain(plain));
    });

    test('a zero stretch, no coins and no income: nothing moves and nothing hangs', () => {
        const state = milker({ coins: 0 });
        const still = ratesWith({ goldPerHour: 0, xpPerHour: 0 });
        const world = worldOf(state, 24 * 30, {}, { rates: still });
        const start = startRun(world, state);
        expect(endOf(world, start, [])).toBe(0);
        expect(finish(betterRule(world, start, [gear('necklace_of_speed')]))).toEqual({ order: [], rule: null });
    });
});

describe('rates', () => {
    test('an action with no price is named and never read as nothing', () => {
        const state = milker();
        const patchy = (s, t) =>
            rates(s, t).map((row, i, all) =>
                i === all.length - 1 ? { ...row, goldPerHour: null, known: false, unpriced: [item('milk')] } : row
            );
        const world = worldOf(state, 24, {}, { rates: patchy });
        const rate = rateAt(world, state, world.skills[0], 55);
        expect(rate.actionHrid).toBe('/actions/milking/35');
        expect(rate.unpriced).toEqual([{ actionHrid: '/actions/milking/50', items: [item('milk')] }]);
        const none = worldOf(state, 24, {}, { rates: (s, t) => rates(s, t).map((row) => ({ ...row, known: false })) });
        expect(rateAt(none, state, none.skills[0], 55)).toMatchObject({ known: false, actionHrid: null });
    });

    test('a lower sale price is taken off the sales when they are given, else off the profit, and that is said', () => {
        const state = milker();
        const exact = worldOf(
            state,
            24,
            { pricing: { saleCut: 0.1 } },
            { rates: (s, t) => rates(s, t).map((row) => ({ ...row, salesPerHour: 3 * row.goldPerHour })) }
        );
        const guessed = worldOf(state, 24, { pricing: { saleCut: 0.1 } });
        const plain = worldOf(state, 24);
        const gold = (world) => rateAt(world, state, world.skills[0], 55).gold;
        expect(gold(exact)).toBeCloseTo(0.7 * gold(plain), 6);
        expect(gold(guessed)).toBeCloseTo(0.9 * gold(plain), 6);
        expect([exact, guessed].map((world) => world.rates.guessedSales)).toEqual([false, true]);
    });

    test('an action that does not sell is not the best one, and is told apart from one with no price', () => {
        const state = milker();
        const last = (s, t, extra) =>
            rates(s, t).map((row, i, all) => (i === all.length - 1 ? { ...row, known: false, ...extra } : row));
        const best = (extra) => {
            const world = worldOf(state, 24, {}, { rates: (s, t) => last(s, t, extra) });
            return rateAt(world, state, world.skills[0], 55);
        };
        const rows = [{ actionHrid: '/actions/milking/50', items: [item('milk')] }];
        const unsold = best({ goldPerHour: null, unpriced: [], unsold: [item('milk')] });
        expect(unsold).toMatchObject({ actionHrid: '/actions/milking/35', unsold: rows, unpriced: [] });
        const both = best({ goldPerHour: null, unpriced: [item('milk')], unsold: [item('milk')] });
        expect(both).toMatchObject({ unsold: [], unpriced: rows });
    });

    test('rough rates are the real ones where pay moves in a straight line, and ask far less', () => {
        const state = milker();
        const world = worldOf(state, 24);
        const rough = variantOf(world, { rough: true });
        for (let level = 1; level <= 120; level++) {
            const real = rateAt(world, state, world.skills[0], level);
            const near = rateAt(rough, state, world.skills[0], level);
            expect(near.actionHrid, `level ${level}`).toBe(real.actionHrid);
            expect(near.gold).toBeCloseTo(real.gold, 4);
            expect(near.xp).toBeCloseTo(real.xp, 4);
        }
        // Every level was read already, so 13 more readings at most
        const fresh = worldOf(state, 24);
        const roughOnly = variantOf(fresh, { rough: true });
        for (let level = 1; level <= 120; level++) rateAt(roughOnly, state, fresh.skills[0], level);
        expect(fresh.read.calls).toBeLessThanOrEqual(15);
    });
});

describe('gear already owned', () => {
    const owned = (name, enhancementLevel, actionTypes = [MILKING]) => ({
        itemHrid: item(name),
        enhancementLevel,
        slot: at(GEAR[name].slot),
        requires: GEAR[name].requires || [],
        actionTypes,
    });
    const holding = (...pieces) =>
        milker({ items: [...milker().items, ...pieces.map((piece) => ({ ...piece, count: 1 }))] });

    test('goes on before anything is bought, for free, on both lines', () => {
        const piece = { itemHrid: item('necklace_of_speed'), enhancementLevel: 3 };
        const state = holding(piece);
        const world = worldOf(state, 24, {}, { ownedGear: [owned('necklace_of_speed', 3)] });
        const start = startRun(world, state);
        expect(start.account.kits[MILKING].equipment[at('neck')]).toEqual(piece);
        expect(start.coins).toBe(state.coins);
        expect(endOf(world, start, [])).toBeGreaterThan(
            endOf(worldOf(state, 24), startRun(worldOf(state, 24), state), [])
        );
        // The same necklace at a lower level has nothing to add then
        const plan = finish(betterRule(world, start, [gear('necklace_of_speed')]));
        expect(plan.order).toEqual([]);
    });

    test('a worse piece stays in the bag, and the best of three goes on', () => {
        const state = holding(
            { itemHrid: item('verdant_brush'), enhancementLevel: 0 },
            { itemHrid: item('crimson_brush'), enhancementLevel: 2 },
            { itemHrid: item('crimson_brush'), enhancementLevel: 4 }
        );
        const pieces = [owned('verdant_brush', 0), owned('crimson_brush', 2), owned('crimson_brush', 4)];
        const world = worldOf(state, 24, {}, { ownedGear: pieces });
        const worn = startRun(world, state).account.kits[MILKING].equipment[at('milking_tool')];
        expect(worn).toEqual({ itemHrid: item('crimson_brush'), enhancementLevel: 4 });
    });

    test('a piece whose level is still to come goes on when it does', () => {
        const state = holding({ itemHrid: item('rainbow_brush'), enhancementLevel: 0 });
        const world = worldOf(state, 24 * 30, {}, { ownedGear: [owned('rainbow_brush', 0)] });
        const start = startRun(world, state);
        const tool = (run) => run.account.kits[MILKING].equipment[at('milking_tool')].itemHrid;
        expect(tool(start)).toBe(item('crimson_brush'));
        expect(tool(runOrder(world, start, []))).toBe(item('rainbow_brush'));
    });
});

// --- Against every order -------------------------------------------------------------------------------------------

/**
 * Seven choices for a bench account: the next two tools, today's best tool enhanced, the shared slots with two
 * enhancement levels of the earrings, and the room.
 */
function choicesFor(state, wearers) {
    const [skill] = Object.keys(state.schedule.shares).map((key) => key.replace('/action_types/', ''));
    const { level } = state.skills[`/skills/${skill}`];
    const best = TIER_LEVEL.findLastIndex((needed) => needed <= level);
    const tool = (tier) => `${TIERS[tier]}_${TOOL_OF[skill]}`;
    return [
        gear(tool(best), [type(skill)], 3),
        gear(tool(Math.min(best + 1, 7)), [type(skill)], best + 1 > 7 ? 5 : 0),
        gear('earrings_of_gathering', wearers),
        gear('earrings_of_gathering', wearers, 3),
        gear('necklace_of_speed', wearers),
        gear('basic_charm', wearers),
        room(ROOM_OF[skill], 2, 3_600_000),
    ];
}

/**
 * The plan's line, written before this ran: never below carrying on, and at most 6.5% of the best order's gain lost
 * (4.5%, the worst of its own bench, plus 2 points).
 */
const LINE = 0.065;

function compare(state, hours, choices) {
    const world = worldOf(state, hours);
    const start = startRun(world, state);
    const carry = endOf(world, start, []);
    const { order, nodes } = finish(everyOrder(world, start, choices));
    const best = endOf(world, start, order) - carry;
    const ours = endOf(world, start, finish(betterRule(world, start, choices)).order) - carry;
    return { best, ours, nodes, lost: best > 0 ? 1 - ours / best : 0 };
}

describe('the better of the two rules against every order', () => {
    test.each([
        [3, 0],
        [7, 0],
        [30, 0],
        [3, 2],
        [7, 2],
        [30, 2],
    ])('an account at 25, 55 and 85 over %i days, tool %i tiers behind', (days, behind) => {
        // The three skills of this game differ in name alone, so one account a level is every result there is
        const accounts = buildBenchAccounts(behind).filter((_, i) => i % 4 === 0);
        const rows = accounts.map((state) => {
            const [actionType] = Object.keys(state.schedule.shares);
            return { id: state.characterId, ...compare(deepFreeze(state), days * 24, choicesFor(state, [actionType])) };
        });
        for (const { id, best, ours, lost } of rows) {
            expect(ours, `${id} ends below carrying on`).toBeGreaterThanOrEqual(0);
            expect(ours, `${id} beats every order`).toBeLessThanOrEqual(best * (1 + 1e-9) + 1e-3);
            expect(lost, `${id} loses too much`).toBeLessThanOrEqual(LINE);
        }
        if (days === 30) expect(rows.some(({ best }) => best > 0)).toBe(true);
    });

    test('the same line in coins and gear, for a plan whose rooms have to earn back their price', () => {
        for (const behind of [0, 2]) {
            for (const state of buildBenchAccounts(behind).filter((_, i) => i % 4 === 0)) {
                const choices = choicesFor(state, Object.keys(state.schedule.shares));
                for (const days of [3, 7, 30]) {
                    const world = worldOf(deepFreeze(state), days * 24, { countRooms: false });
                    const start = startRun(world, state);
                    const end = (order) => valueOf(runOrder(world, start, order), start).sellable;
                    const carry = end([]);
                    const best = end(finish(everyOrder(world, start, choices)).order) - carry;
                    const { order } = finish(betterRule(world, start, choices));
                    const ours = end(order) - carry;
                    const label = `${state.characterId}, ${days} days`;
                    expect(ours, label).toBeGreaterThanOrEqual(best * (1 - LINE));
                    for (const row of order) {
                        expect(end(order) - end(order.filter((other) => other !== row)), label).toBeGreaterThan(0);
                    }
                }
            }
        }
    });

    test('two skills that share earrings, a necklace and a charm', () => {
        const state = buildHardAccounts().sharedEarrings;
        const both = [MILKING, FORAGING];
        const choices = [
            gear('crimson_brush'),
            gear('crimson_shears', [FORAGING], 3),
            gear('earrings_of_gathering', both, 3),
            gear('earrings_of_gathering', both, 5),
            gear('necklace_of_speed', both),
            gear('basic_charm', both),
            room('garden', 1, 1_200_000),
        ];
        for (const days of [3, 7, 30]) {
            const { ours, lost } = compare(deepFreeze(state), days * 24, choices);
            expect(ours).toBeGreaterThanOrEqual(0);
            expect(lost, `${days} days`).toBeLessThanOrEqual(LINE);
        }
    });
});

describe('the rules', () => {
    const setup = (state, days, over) => {
        const world = worldOf(state, days * 24, {}, over);
        return { world, start: startRun(world, state) };
    };

    test('neither buys what cannot earn itself back before the end; a room, counted at cost, only rollout does', () => {
        const state = milker({ coins: 60_000_000 });
        const { world, start } = setup(state, 0.25);
        const choices = choicesFor(state, [MILKING]);
        const pieces = choices.filter(({ kind }) => kind === 'gear');
        expect(finish(payback(world, start, choices))).toEqual([]);
        expect(finish(rollout(world, start, pieces))).toEqual([]);
        expect(ids(finish(rollout(world, start, choices)))).toEqual(['room:dairy_barn:2']);
    });

    test('rollout buys what helps on the way to what it saves for', () => {
        const state = milker({ coins: 0 });
        const { world, start } = setup(state, 30, levelless);
        const brush = gear('crimson_brush', [MILKING], 3);
        const cheap = room('dairy_barn', 2, 200_000);
        const choices = [brush, cheap];
        const plain = finish(rollout(world, start, choices, { stones: false }));
        const stones = finish(rollout(world, start, choices));
        expect(ids(plain)).toEqual([brush.id, cheap.id]);
        expect(ids(stones)).toEqual([cheap.id, brush.id]);
        expect(endOf(world, start, stones)).toBeGreaterThan(endOf(world, start, plain));
    });

    test('tidy drops what takes net worth away, what adds nothing and what never comes', () => {
        const state = milker({ coins: 60_000_000 });
        const { world, start } = setup(state, 3);
        const dear = gear('necklace_of_speed', [MILKING], 5);
        const useless = room('kitchen', 1, 0);
        const never = gear('celestial_brush');
        const good = room('dairy_barn', 2, 100_000);
        const { order } = finish(tidy(world, start, [dear, useless, never, good]));
        expect(ids(order)).toEqual([good.id]);
    });

    test('ties: of two equal plans the shorter is kept, and a choice with an equal twin is bought once', () => {
        const state = milker({ coins: 60_000_000 });
        const { world, start } = setup(state, 30);
        const good = room('dairy_barn', 2, 100_000);
        const twin = { ...good, id: 'twin' };
        const { order } = finish(everyOrder(world, start, [good, twin, room('kitchen', 1, 0)]));
        expect(ids(order)).toEqual([good.id]);
        expect(finish(betterRule(world, start, [twin, good])).order).toHaveLength(1);
    });

    test('nothing given is changed', () => {
        const state = milker();
        const { world, start } = setup(state, 30);
        const choices = deepFreeze(choicesFor(state, [MILKING]));
        const before = JSON.stringify([start, [...start.levels]]);
        finish(betterRule(world, start, choices));
        expect(JSON.stringify([start, [...start.levels]])).toBe(before);
    });

    test('buy leaves the run it was given standing where it was, one purchase further', () => {
        const state = milker({ coins: 50_000_000 });
        const { world, start } = setup(state, 3);
        const at0 = whenBuyable(world, trailOf(world, start), gear('necklace_of_speed'));
        buy(world, at0, gear('necklace_of_speed'));
        expect(at0.t).toBe(0);
        expect(at0.coins).toBe(38_000_000);
        expect(start.bought).toEqual([]);
    });
});

describe('made-up games by the hundred', () => {
    /** Numbers that are the same on every run */
    const seeded = (seed) => () => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return seed / 2_147_483_648;
    };

    test('the plan never ends below carrying on, and never above the best order', () => {
        const names = Object.keys(GEAR).filter((name) => /brush|earrings|necklace|charm/.test(name));
        let worse = 0;
        const lost = [];
        for (let seed = 1; seed <= 120; seed++) {
            const random = seeded(seed);
            const pick = (list) => list[Math.floor(random() * list.length)];
            const base = pick([buildBenchAccounts(1)[0], buildBenchAccounts(1)[1], buildBenchAccounts(1)[2]]);
            const state = deepFreeze({ ...base, coins: Math.floor(random() ** 3 * 100_000_000) });
            const choices = new Map([['room:dairy_barn:2', room('dairy_barn', 2, Math.floor(random() * 2e7))]]);
            while (choices.size < 5) {
                const one = gear(pick(names), [MILKING], Math.floor(random() * 6));
                choices.set(one.id, one);
            }
            const row = compare(state, 24 * pick([1, 3, 10, 30, 60]), [...choices.values()]);
            expect(row.ours, `seed ${seed}`).toBeGreaterThanOrEqual(0);
            expect(row.ours, `seed ${seed}`).toBeLessThanOrEqual(row.best * (1 + 1e-9) + 1e-3);
            if (row.lost > LINE) worse++;
            lost.push(row.lost);
        }
        // Not held to the line, which was set for accounts of the bench: this only says how the rules do off it
        expect(worse / lost.length).toBeLessThan(0.1);
    });
});
