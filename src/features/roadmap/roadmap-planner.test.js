/**
 * The roadmap's plan and every way it can end, on fake adapters whose figures can be worked out by hand: a skill makes
 * 1,000,000 an hour, no level ever comes, and each piece adds a share to that.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import {
    ACCOUNT_CLIENT_DATA,
    buildBenchAccounts,
    buildHardAccounts,
    gearPurchase,
    TAKEN_AT,
} from '../../__fixtures__/account-states.js';
import { floorPriceAfterTax } from '../../utils/profit-constants.js';
import { applyExclusions } from './roadmap-inputs.js';
import { liveAdapters, livePricings, planBasis, planRoadmap, SALE_CUT } from './roadmap-planner.js';

const item = (name) => `/items/${name}`;
const type = (name) => `/action_types/${name}`;
const at = (slot) => `/item_locations/${slot}`;
const MILKING = type('milking');
const FORAGING = type('foraging');
const DAYS = 30;
const HOURS = DAYS * 24;
const INCOME = 1_000_000;
const M = 1_000_000;

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        Object.values(value).forEach(deepFreeze);
    }
    return value;
}
/** Milking at level 55 with a crimson brush; frozen, so a write to it throws */
const account = (overrides = {}) => deepFreeze({ ...buildBenchAccounts(0)[1], coins: 10 * M, ...overrides });

const NECK = 'necklace_of_efficiency';
const EARS = 'earrings_of_gathering';
const neck = (coins = 10 * M, overrides = {}) => gearPurchase(NECK, 'neck', coins, overrides);
const ears = (coins = 10 * M, overrides = {}) => gearPurchase(EARS, 'earrings', coins, overrides);
const barn = (coins, overrides = {}) => ({
    id: 'room:dairy_barn:2',
    kind: 'room',
    roomHrid: '/house_rooms/dairy_barn',
    toLevel: 2,
    requires: [],
    after: null,
    cost: { coins, known: true, lines: [{ itemHrid: item('coin'), count: coins, unitPrice: 1 }] },
    ...overrides,
});

/**
 * Adapters over a made-up game.
 * @param {Object} game - `offers`; `adds`: what each piece adds to the income, by name; `sells`: what each brings
 *   before tax, 9,000,000 when left out; `base`: income by action type; `rate`: fields over every rate
 */
function gameOf({ offers = [], adds = {}, sells = {}, base = {}, rate = {}, ...rest } = {}) {
    const rates = vi.fn((state, actionType) => {
        const own = `${actionType.replace('/action_types/', '')}_tool`;
        let share = 0.02 * ((state.houseRooms['/house_rooms/dairy_barn'] || 1) - 1);
        for (const [slot, piece] of Object.entries(state.kits[actionType].equipment)) {
            if (slot.endsWith('_tool') && slot !== at(own)) continue;
            share += (adds[piece.itemHrid.replace('/items/', '')] || 0) * (1 + 0.1 * (piece.enhancementLevel || 0));
        }
        const row = {
            actionHrid: `${actionType}/only`,
            requiredLevel: 1,
            goldPerHour: (base[actionType] ?? INCOME) * (1 + share),
            xpPerHour: 0,
            known: true,
            unpriced: [],
            countsUpgradeCrafts: false,
        };
        return [{ ...row, ...(typeof rate === 'function' ? rate(actionType) : rate) }];
    });
    return {
        rates,
        purchases: vi.fn(() => offers),
        levelXp: [0, 0],
        salePrice: ({ itemHrid }) => {
            const name = itemHrid.replace('/items/', '');
            return name in sells ? sells[name] : 9 * M;
        },
        ...rest,
    };
}
const plan = (game, { state = account(), ...options } = {}) =>
    planRoadmap(state, gameOf(game), { horizonHours: HOURS, ...options });
const idsOf = (steps) => steps.map(({ id }) => id);
const RESALE = floorPriceAfterTax(9 * M);

beforeEach(() => vi.spyOn(dataManager, 'getInitClientData').mockReturnValue(ACCOUNT_CLIENT_DATA));
afterEach(() => vi.restoreAllMocks());

// --- A plan --------------------------------------------------------------------------------------------------------

describe('a plan', () => {
    test('one candidate: bought now, with the gain worked out by hand', async () => {
        const result = await plan({ offers: [neck()], adds: { [NECK]: 0.1 } });
        const gain = 0.1 * INCOME * HOURS - 10 * M + RESALE;
        expect(result).toMatchObject({ status: 'plan', rule: 'every-order', nextHeld: null, shortAt: null });
        expect(result.orders).toEqual({ checked: true, choices: 1 });
        expect(result.gain.netWorth.mid).toBeCloseTo(gain, 0);
        expect(result.gain.clear).toBe(true);
        const [step] = result.steps;
        expect(step).toMatchObject({ id: `gear:${NECK}`, group: 'next', paysBack: true, doubts: [], thin: false });
        expect(step.netCost).toEqual({ low: 10 * M, mid: 10 * M, high: 10 * M });
        expect(step.day).toEqual({ low: 0, mid: 0, high: 0 });
        expect(step.worth.mid).toBeCloseTo(gain, 0);
        // The chart: a day apart, from nothing to the end
        expect(result.days).toHaveLength(DAYS + 1);
        expect(result.days[0].carry.mid).toBe(0);
        expect(result.days.at(-1)).toMatchObject({ day: DAYS });
        expect(result.days.at(-1).carry.mid).toBeCloseTo(INCOME * HOURS, 0);
        expect(result.days.at(-1).plan.mid).toBeCloseTo(INCOME * HOURS + gain, 0);
        expect(result.days[15].carry.mid).toBeCloseTo((INCOME * HOURS) / 2, 0);
    });

    test('purchases whose order makes no difference are "then", and a sure one that is not is "inOrder"', async () => {
        const offers = [
            neck(3 * M),
            ears(3 * M),
            gearPurchase('rainbow_brush', 'milking_tool', 3 * M),
            gearPurchase('gatherer_cape_refined', 'back', 400 * M),
        ];
        const adds = { [NECK]: 0.2, [EARS]: 0.2, rainbow_brush: 0.2, gatherer_cape_refined: 2 };
        const result = await plan({ offers, adds, sells: { gatherer_cape_refined: 390 * M } });
        const groups = Object.fromEntries(result.steps.map(({ id, group }) => [id, group]));
        expect(Object.values(groups).filter((group) => group === 'next')).toHaveLength(1);
        expect(Object.values(groups).filter((group) => group === 'then')).toHaveLength(2);
        expect(groups['gear:gatherer_cape_refined']).toBe('inOrder');
    });

    test('more than seven choices are planned by the rules, and the result says so', async () => {
        const slots = ['neck', 'earrings', 'back', 'milking_tool'];
        const names = [NECK, EARS, 'gatherer_cape_refined', 'rainbow_brush'];
        const offers = names.flatMap((name, i) =>
            [0, 1, 2].map((enhancementLevel) => {
                const coins = (5 + i) * M * (1 + enhancementLevel);
                const line = { itemHrid: item(name), enhancementLevel, count: 1, unitPrice: coins, side: 'ask' };
                return gearPurchase(name, slots[i], coins, {
                    id: `gear:${name}:${enhancementLevel}`,
                    enhancementLevel,
                    cost: { coins, known: true, lines: [line] },
                });
            })
        );
        const result = await plan({ offers, adds: Object.fromEntries(names.map((name) => [name, 0.1])) });
        expect(result.status).toBe('plan');
        expect(['payback', 'rollout']).toContain(result.rule);
        expect(result.orders).toEqual({ checked: false, choices: 12 });
        expect(new Set(idsOf(result.steps)).size).toBe(result.steps.length);
        // One a slot stays on at the end, whatever was worn on the way
        expect(new Set(result.steps.map(({ purchase }) => purchase.slot)).size).toBe(4);
    });

    test('a piece two skills wear is bought once and paid for by both', async () => {
        const state = deepFreeze({ ...buildHardAccounts().sharedEarrings, coins: 10 * M });
        const both = neck(10 * M, { wearers: [MILKING, FORAGING] });
        const result = await plan({ offers: [both], adds: { [NECK]: 0.1 } }, { state });
        expect(result.steps).toHaveLength(1);
        // 60% and 40% of the hours
        expect(result.gain.netWorth.mid).toBeCloseTo(0.1 * INCOME * HOURS - 10 * M + RESALE, 0);
    });

    test('the piece it replaces is sold, and one nothing says the price of is named', async () => {
        const offers = [gearPurchase('rainbow_brush', 'milking_tool', 10 * M)];
        offers[0].cost.lines[0].thin = true;
        offers[0].replaces = [{ itemHrid: item('crimson_brush'), enhancementLevel: 0, sellPrice: 1 * M }];
        // The offer's own figure for the old one follows the player's mode; what a buyer pays is what counts
        offers[0].replaces[0].sellPrice = 5 * M;
        const sells = { rainbow_brush: null, crimson_brush: M };
        const result = await plan({ offers, adds: { rainbow_brush: 0.5 }, sells });
        const [step] = result.steps;
        expect(step.sold).toEqual([
            { itemHrid: item('crimson_brush'), enhancementLevel: 0, coins: floorPriceAfterTax(M) },
        ]);
        expect(step.netCost.mid).toBe(10 * M - floorPriceAfterTax(M));
        expect(step).toMatchObject({ resaleUnknown: true, thin: true });
    });

    test('what the player took out is not suggested, nor what can only come after it', async () => {
        const three = barn(M, { id: 'room:dairy_barn:3', toLevel: 3, after: 'room:dairy_barn:2' });
        const offers = [barn(M), three, neck()];
        const result = await plan(
            { offers, adds: { [NECK]: 0.1 } },
            { filter: (purchases) => applyExclusions(purchases, new Set(['room:dairy_barn:2'])) }
        );
        expect(idsOf(result.steps)).toEqual([`gear:${NECK}`]);
    });

    test('the same plan in slices of no time at all, with word after each set of prices', async () => {
        const game = { offers: [neck(), ears(8 * M), barn(3 * M)], adds: { [NECK]: 0.1, [EARS]: 0.05 } };
        const pricings = [{ id: 'player' }, { id: 'worse', saleCut: 0.05 }];
        const told = [];
        const whole = await plan(game, { pricings });
        const sliced = await plan(game, { pricings, sliceMs: 0, onProgress: (row) => told.push(row) });
        expect(sliced).toEqual(whole);
        expect(told).toEqual([
            { done: 1, of: 2 },
            { done: 2, of: 2 },
        ]);
    });
});

// --- Gear already owned --------------------------------------------------------------------------------------------

describe('gear already owned', () => {
    const held = { itemHrid: item(NECK), enhancementLevel: 3 };
    const owned = [{ ...held, slot: at('neck'), requires: [], actionTypes: [MILKING] }];
    const state = account({ items: [...account().items, { ...held, count: 1 }] });

    test('is put on first on both lines, so the plan takes no credit for it', async () => {
        const game = { offers: [ears()], adds: { [NECK]: 0.1, [EARS]: 0.1 }, ownedGear: () => owned };
        const result = await plan(game, { state });
        expect(result.wearFirst).toEqual([{ actionType: MILKING, slot: at('neck'), ...held }]);
        expect(result.days.at(-1).carry.mid).toBeCloseTo(1.13 * INCOME * HOURS, 0);
        expect(result.gain.netWorth.mid).toBeCloseTo(0.1 * INCOME * HOURS - 10 * M + RESALE, 0);
    });

    test('the offers are asked for with it on, and a lesser copy is not bought', async () => {
        const adapters = gameOf({ offers: [neck()], adds: { [NECK]: 0.1 }, ownedGear: () => owned });
        const result = await planRoadmap(state, adapters, { horizonHours: HOURS });
        expect(adapters.purchases.mock.calls[0][0].kits[MILKING].equipment[at('neck')]).toEqual(held);
        expect(result.status).toBe('nothing-worth-buying');
        expect(result.wearFirst).toHaveLength(1);
    });
});

// --- Every way it can end ------------------------------------------------------------------------------------------

describe('every way it can end', () => {
    test('nothing worth buying: it adds nothing, or costs more than it brings before the end', async () => {
        const idle = await plan({ offers: [neck()], adds: {} });
        expect(idle).toMatchObject({ status: 'nothing-worth-buying', steps: [], gain: null });
        expect(idle.days.at(-1).plan).toEqual(idle.days.at(-1).carry);
        const late = await plan({ offers: [neck()], adds: { [NECK]: 0.1 } }, { horizonHours: 6 });
        expect(late.status).toBe('nothing-worth-buying');
        expect(late.days.map(({ day }) => day)).toEqual([0, 0.25]);
    });

    test('a piece that sells far below its price is not bought for a gain it cannot carry', async () => {
        const game = { offers: [neck(100 * M)], adds: { [NECK]: 0.1 } };
        const state = account({ coins: 100 * M });
        // 72M of income against 100M paid: only what it still sells for decides
        expect((await plan({ ...game, sells: { [NECK]: 10 * M } }, { state })).status).toBe('nothing-worth-buying');
        expect((await plan({ ...game, sells: { [NECK]: 90 * M } }, { state })).status).toBe('plan');
    });

    test('nothing to buy: no offer at all', async () => {
        expect(await plan({ offers: [] })).toMatchObject({ status: 'nothing-to-buy', notPriced: [] });
    });

    test('no price for anything: the purchases are listed, not planned as free', async () => {
        const unknown = neck(0, { cost: { coins: 0, known: false, lines: [] } });
        const result = await plan({ offers: [unknown], adds: { [NECK]: 1 } });
        expect(result).toMatchObject({ status: 'purchases-unpriced', steps: [] });
        expect(idsOf(result.notPriced)).toEqual([`gear:${NECK}`]);
    });

    test('an unpriced purchase beside a priced one stays on the list of a plan', async () => {
        const unknown = ears(0, { cost: { coins: 0, known: false, lines: [] } });
        const result = await plan({ offers: [unknown, neck()], adds: { [NECK]: 0.1, [EARS]: 1 } });
        expect(result.status).toBe('plan');
        expect(idsOf(result.steps)).toEqual([`gear:${NECK}`]);
        expect(idsOf(result.notPriced)).toEqual([`gear:${EARS}`]);
    });

    test('out of reach: how many wait for coins, and how many for a level', async () => {
        const locked = ears(M, { requires: [{ skillHrid: '/skills/milking', level: 150 }] });
        const offers = [neck(1e12), locked, barn(1e12)];
        const result = await plan({ offers, adds: { [NECK]: 1, [EARS]: 1 } });
        expect(result).toMatchObject({ status: 'out-of-reach', outOfReach: { coins: 2, level: 1 } });
    });

    test('out of reach: a second room level waits for coins like the first, not for a level', async () => {
        const next = barn(2e12, { id: 'room:dairy_barn:3', toLevel: 3, after: 'room:dairy_barn:2' });
        const result = await plan({ offers: [barn(1e12), next] });
        expect(result).toMatchObject({ status: 'out-of-reach', outOfReach: { coins: 2, level: 0 } });
    });

    test('no coins and no income: nothing is bought, and nothing hangs', async () => {
        const result = await plan(
            { offers: [neck()], adds: { [NECK]: 1 }, base: { [MILKING]: 0 } },
            { state: account({ coins: 0 }) }
        );
        expect(result).toMatchObject({ status: 'out-of-reach', outOfReach: { coins: 1, level: 0 } });
        expect(result.days.at(-1).carry.mid).toBe(0);
    });

    test('no known income: nothing is planned, and what has no price is named', async () => {
        const rate = { known: false, goldPerHour: null, unpriced: [item('milk')] };
        const result = await plan({ offers: [neck()], adds: { [NECK]: 1 }, rate });
        expect(result.status).toBe('rates-unpriced');
        expect(result.skills[0]).toMatchObject({ known: false, goldPerHour: null });
        expect(result.skills[0].unpriced).toEqual([{ actionHrid: `${MILKING}/only`, items: [item('milk')] }]);
    });

    test('one of two skills has no known income: its own gear is not judged, the rest is planned', async () => {
        const state = deepFreeze({ ...buildHardAccounts().sharedEarrings, coins: 20 * M });
        const shears = gearPurchase('crimson_shears', 'foraging_tool', M, { wearers: [FORAGING] });
        shears.id = 'shears';
        shears.enhancementLevel = 5;
        shears.cost.lines[0].enhancementLevel = 5;
        const result = await plan(
            {
                offers: [neck(), shears],
                adds: { [NECK]: 0.1 },
                rate: (actionType) => (actionType === FORAGING ? { known: false, goldPerHour: null } : {}),
            },
            { state }
        );
        expect(result.status).toBe('plan');
        expect(idsOf(result.steps)).toEqual([`gear:${NECK}`]);
        expect(idsOf(result.notJudged)).toEqual(['shears']);
        expect(result.skills.map(({ goldPerHour }) => goldPerHour)).toEqual([expect.any(Number), null]);
    });

    test('no schedule, and a schedule of skills that are not planned', async () => {
        const none = account({ schedule: { hoursPerDay: 24, shares: {} } });
        expect((await plan({ offers: [neck()] }, { state: none })).status).toBe('no-schedule');
        const alchemy = account({ schedule: { hoursPerDay: 24, shares: { [type('alchemy')]: 1 } } });
        const adapters = { offers: [neck()], plans: (actionType) => actionType === MILKING };
        expect((await plan(adapters, { state: alchemy })).status).toBe('skills-not-planned');
    });

    test.each(['ironcow', 'legacy_ironcow'])(
        'an Iron Cow (%s) gets no plan, whatever is on offer',
        async (gameMode) => {
            const shop = ears(M);
            shop.cost.lines[0].side = 'shop';
            const adapters = gameOf({ offers: [shop, barn(5 * M)], adds: { [EARS]: 1 } });
            const result = await planRoadmap(account({ gameMode }), adapters, { horizonHours: HOURS });
            expect(result).toMatchObject({ status: 'ironCow', steps: [], gain: null, skills: [], days: [] });
            // Nothing is read at prices it cannot sell at
            expect(adapters.rates).not.toHaveBeenCalled();
            const idle = account({ gameMode, schedule: { hoursPerDay: 24, shares: {} } });
            expect((await plan({}, { state: idle })).status).toBe('ironCow');
        }
    );

    test('a skill at a loss is named, with the hour the coins run out', async () => {
        const result = await plan({ offers: [neck()], base: { [MILKING]: -100_000 } });
        expect(result.status).toBe('nothing-worth-buying');
        expect(result.skills[0]).toMatchObject({ losesGold: true, goldPerHour: -100_000 });
        expect(result.shortAt).toBeCloseTo(100, 6);
        expect(result.days.at(-1).carry.mid).toBe(-10 * M);
    });

    test('a skill at a loss that a purchase makes less of a loss gets a plan', async () => {
        // Each share of the pay it adds is taken off the loss here
        const game = { offers: [neck(M)], adds: { [NECK]: -0.5 }, base: { [MILKING]: -50_000 }, sells: { [NECK]: M } };
        const result = await plan(game, { state: account({ coins: 100 * M }) });
        expect(result.status).toBe('plan');
        expect(result.skills[0].losesGold).toBe(true);
    });

    test('stopped part of the way', async () => {
        let looks = 0;
        const result = await plan(
            { offers: [neck(), ears()], adds: { [NECK]: 0.1 } },
            { sliceMs: 0, stopped: () => ++looks > 2 }
        );
        expect(result).toEqual({ status: 'stopped' });
        expect(looks).toBe(3);
    });

    test('changed: the buffs moved before it started, or on the way', async () => {
        const game = { offers: [neck()], adds: { [NECK]: 0.1 } };
        const early = await plan({ ...game, stamp: () => 'now' }, { stamp: 'when it was read' });
        expect(early).toEqual({ status: 'changed' });
        let looks = 0;
        const late = await plan(
            { ...game, stamp: () => (++looks > 3 ? 'later' : 'now') },
            { stamp: 'now', sliceMs: 0 }
        );
        expect(late).toEqual({ status: 'changed' });
        const same = await plan({ ...game, stamp: () => 'now' }, { stamp: 'now' });
        expect(same.status).toBe('plan');
    });

    test('changed: the prices moved, or the character did; any other fault is not swallowed', async () => {
        const game = { offers: [neck()], adds: { [NECK]: 0.1 } };
        let version = 0;
        expect(await plan({ ...game, inputs: () => String(version++) })).toEqual({ status: 'changed' });
        const fail = (problem) => () => {
            throw Object.assign(new Error('no'), { problem });
        };
        expect(await plan({ ...game, purchases: fail('character') })).toEqual({ status: 'changed' });
        await expect(plan({ ...game, purchases: fail('slot') })).rejects.toThrow('no');
    });

    test('a new price file with the same prices is no change, however often one comes', async () => {
        const game = gameOf({ offers: [neck()], adds: { [NECK]: 0.1 } });
        const still = await planRoadmap(account(), { ...game, inputs: () => 'one' }, { horizonHours: HOURS });
        let looks = 0;
        const told = [];
        const result = await planRoadmap(
            account(),
            { ...game, inputs: () => String(Math.floor(++looks / 5)) },
            { horizonHours: HOURS, sliceMs: 0, lookMs: 0, onProgress: ({ done }) => told.push(done) }
        );
        expect(looks).toBeGreaterThan(15);
        expect(result).toEqual(still);
        expect(result.status).toBe('plan');
        expect(told).toEqual([1]);
        expect(await planBasis(account(), game, { horizonHours: HOURS })).toBe(result.basis);
    });

    test('the basis moves with a price, a bill, a resale and the gear worn, and with nothing else', async () => {
        const game = { offers: [neck()], adds: { [NECK]: 0.1 } };
        const pricings = [{ id: 'player' }, { id: 'worse', saleCut: 0.15 }];
        const basisOf = (changed = {}, options = {}) =>
            planBasis(account(), gameOf({ ...game, ...changed }), { horizonHours: HOURS, pricings, ...options });
        const basis = await basisOf();
        expect(await basisOf()).toBe(basis);
        for (const changed of [
            { base: { [MILKING]: INCOME + 1 } },
            { rate: { salesPerHour: 2 * M } },
            { offers: [neck(10 * M + 1)] },
            { offers: [neck(), ears()] },
            { sells: { [NECK]: 9 * M - 1 } },
            { account: () => 'other gear' },
        ]) {
            expect(await basisOf(changed), JSON.stringify(changed)).not.toBe(basis);
        }
    });

    test('prices that moved once, on the way or at the end, are planned again from nothing', async () => {
        const at = (version) => ({ offers: [neck()], adds: { [NECK]: 0.1 }, base: { [MILKING]: (1 + version) * M } });
        const inputs = () => 'one';
        const fresh = await plan({ ...at(1), inputs });
        // Once the plan has read its first rates, and once it has an order
        const moments = [(seen) => seen.size === 2, (seen, told) => told.includes(1)];
        for (const moves of moments) {
            const [before, later] = [gameOf(at(0)), gameOf(at(1))];
            let now = before;
            const seen = new Set();
            const told = [];
            const result = await planRoadmap(
                account(),
                {
                    ...before,
                    rates: (state, actionType, options) => {
                        seen.add(options.sharedPrices);
                        return now.rates(state, actionType, options);
                    },
                    inputs: () => {
                        if (moves(seen, told)) now = later;
                        return now === later ? 'later' : 'before';
                    },
                    account: () => null,
                },
                { horizonHours: HOURS, sliceMs: 0, lookMs: 0, onProgress: ({ done }) => told.push(done) }
            );
            expect(result).toEqual(fresh);
            expect(result.gain.netWorth.mid).not.toBe((await plan(at(0))).gain.netWorth.mid);
            // The figures of both tries were read afresh, and so was each plan: nothing kept for a run is carried over
            expect(seen.size).toBe(4);
            expect(told.at(-1)).toBe(1);
            expect(told.filter((done) => done === 0)).toHaveLength(1);
        }
    });

    test('changed: prices that move again, or with the levels or gear the state was read from', async () => {
        const run = async (versionOf, accountNow = () => 'mine') => {
            let looks = 0;
            let version = 0;
            const game = gameOf({ offers: [neck()], adds: { [NECK]: 0.1 } });
            const told = [];
            const result = await planRoadmap(
                account(),
                {
                    ...game,
                    rates: (...args) => game.rates(...args).map((row) => ({ ...row, goldPerHour: INCOME + version })),
                    inputs: () => String((version = versionOf(++looks))),
                    account: accountNow,
                },
                { horizonHours: HOURS, sliceMs: 0, lookMs: 0, onProgress: ({ done }) => told.push(done) }
            );
            return [result, told.filter((done) => done === 0).length];
        };
        expect(await run((looks) => Math.floor(looks / 6))).toEqual([{ status: 'changed' }, 1]);
        let reads = 0;
        const levelled = () => String(++reads > 2);
        expect(await run((looks) => (looks > 3 ? 1 : 0), levelled)).toEqual([{ status: 'changed' }, 0]);
        // Levels alone, found at the end
        reads = 0;
        expect(await run(() => 0, levelled)).toEqual([{ status: 'changed' }, 0]);
    });

    test('stopped in the second try', async () => {
        let looks = 0;
        const told = [];
        const result = await planRoadmap(
            account(),
            {
                ...gameOf({ offers: [neck()] }),
                salePrice: () => (looks > 2 ? 1 : 2),
                inputs: () => String(++looks > 2),
            },
            {
                horizonHours: HOURS,
                sliceMs: 0,
                lookMs: 0,
                onProgress: (row) => told.push(row),
                stopped: () => told.length > 0,
            }
        );
        expect(result).toEqual({ status: 'stopped' });
        expect(told).toEqual([{ done: 0, of: 1 }]);
    });

    test('the page gets a turn between any two readings of what is on offer', async () => {
        const steps = [];
        const game = gameOf({ offers: [neck(), ears()], adds: { [NECK]: 0.1, [EARS]: 0.05 } });
        const offers = game.purchases;
        await planRoadmap(
            account(),
            {
                ...game,
                purchases: (...args) => {
                    steps.push('offers');
                    return offers(...args);
                },
            },
            {
                horizonHours: HOURS,
                sliceMs: 0,
                pricings: [{ id: 'a' }, { id: 'b', run: (fn) => fn() }],
                stopped: () => steps.push('turn') && false,
            }
        );
        const [first, second] = [steps.indexOf('offers'), steps.lastIndexOf('offers')];
        expect(second).toBeGreaterThan(first);
        for (const at of [first, second]) expect([steps[at - 1], steps[at + 1]]).toEqual(['turn', 'turn']);
    });

    test.each([0, -1, NaN, undefined])('a horizon of %s is refused', async (horizonHours) => {
        await expect(plan({}, { horizonHours })).rejects.toThrow(RangeError);
    });
});

// --- The order where it hardly matters, and the lead by day ----------------------------------------------------------

describe('where the order hardly matters', () => {
    // With the coins for both, both are bought at once: the neck adds little for its price, the earrings much
    const both = (earsOverrides = {}) => ({
        offers: [neck(300 * M), ears(1 * M, earsOverrides)],
        adds: { [NECK]: 0.1, [EARS]: 0.4 },
        sells: { [NECK]: 300 * M, [EARS]: 1 * M },
    });
    const rich = () => ({ state: account({ coins: 500 * M }) });

    test('the surest bargain goes first, and is what to buy next', async () => {
        const result = await plan(both(), rich());
        expect(idsOf(result.steps)).toEqual([`gear:${EARS}`, `gear:${NECK}`]);
        expect(result.steps[0].group).toBe('next');
    });

    test("never where it leaves a step that loses at the player's own prices", async () => {
        // The cheap necklace pays only when it is worn until the better one: behind the earrings it no longer does,
        // which is far less than 1% of the gain
        const better = neck(50 * M, { id: 'gear:better', enhancementLevel: 40 });
        const offers = [neck(1 * M), better, ears(4 * M)];
        const game = { offers, adds: { [NECK]: 0.02, [EARS]: 0.02 }, sells: { [NECK]: 0, [EARS]: 0 } };
        const result = await plan(game, { state: account({ coins: 0 }) });
        expect(idsOf(result.steps)).toEqual([`gear:${NECK}`, `gear:${EARS}`, 'gear:better']);
        for (const { sellable } of result.steps) expect(sellable.mid).toBeGreaterThan(0);
    });

    test('never one that waits for coins or a level ahead of one that can be bought today', async () => {
        // The earrings keep their price and so are the better bargain, and their order moves the end by under 1%
        const offers = [neck(10 * M), ears(20 * M)];
        const game = { offers, adds: { [NECK]: 0.016, [EARS]: 0.02 }, sells: { [NECK]: 0, [EARS]: 20 * M } };
        const waits = await plan(game, { state: account({ coins: 10 * M }) });
        expect(idsOf(waits.steps)).toEqual([`gear:${NECK}`, `gear:${EARS}`]);
        expect(waits.steps[0]).toMatchObject({ group: 'next', day: { mid: 0 } });
        // With the coins for both today, the better bargain goes first
        const both = await plan(game, { state: account({ coins: 30 * M }) });
        expect(idsOf(both.steps)).toEqual([`gear:${EARS}`, `gear:${NECK}`]);
    });

    test('never ahead of one it depends on', async () => {
        const result = await plan(both({ after: `gear:${NECK}` }), rich());
        expect(idsOf(result.steps)).toEqual([`gear:${NECK}`, `gear:${EARS}`]);
    });

    test('the lead by day is each set of prices against its own carrying on, and ends at the gain', async () => {
        const result = await plan(
            { offers: [neck()], adds: { [NECK]: 0.1 } },
            { pricings: [{ id: 'player' }, { id: 'dear', gearPrice: () => 12 * M }] }
        );
        expect(result.days[0].lead.mid).toBeCloseTo(RESALE - 10 * M, 0);
        for (const bound of ['low', 'mid', 'high']) {
            expect(result.days.at(-1).lead[bound]).toBeCloseTo(result.gain.netWorth[bound], 0);
        }
        expect(result.days.at(-1).lead.low).toBeLessThan(result.days.at(-1).lead.high);
    });
});

// --- What speaks against a step ------------------------------------------------------------------------------------

describe('what is held back', () => {
    describe('rooms that do not earn back their price', () => {
        const third = (coins) =>
            barn(coins, { id: 'room:dairy_barn:3', toLevel: 3, after: 'room:dairy_barn:2', requires: [] });
        const EARNS = 0.02 * INCOME * HOURS;
        const rich = { state: account({ coins: 400 * M }) };
        const apart = (result) => result.notPaidBack.map(({ id, price, short }) => [id, price, Math.round(short)]);

        test('with nothing else to buy: not paid back, no steps and no gain, and by how much', async () => {
            // 14.4M earned for 15M paid: more net worth, since the room counts at cost, and fewer coins
            const result = await plan({ offers: [barn(15 * M)] }, rich);
            expect(result).toMatchObject({ status: 'not-paid-back', steps: [], gain: null });
            expect(apart(result)).toEqual([['room:dairy_barn:2', 15 * M, 15 * M - EARNS]]);
            expect(result.days.at(-1).plan).toEqual(result.days.at(-1).carry);
            // Exactly its price is not more than its price
            expect((await plan({ offers: [barn(EARNS)] }, rich)).steps).toEqual([]);
            const paid = await plan({ offers: [barn(14 * M)] }, rich);
            expect(paid).toMatchObject({ status: 'plan', notPaidBack: [], steps: [{ paysBack: true }] });
        });

        test("the plan is the one it would be without them, and the figures are that plan's", async () => {
            const game = { adds: { [NECK]: 0.3, [EARS]: 0.1 }, sells: { [NECK]: 4 * M } };
            const poor = { state: account({ coins: 5 * M }) };
            const without = await plan({ ...game, offers: [neck(5 * M), ears()] }, poor);
            const offers = [barn(30 * M), third(300 * M), neck(5 * M), ears()];
            const result = await plan({ ...game, offers }, poor);
            expect(without.steps).toHaveLength(2);
            for (const name of ['status', 'steps', 'gain', 'days']) expect(result[name]).toEqual(without[name]);
            expect(result.steps[0].group).toBe('next');
            expect(apart(result).map(([id]) => id)).toEqual(['room:dairy_barn:2', 'room:dairy_barn:3']);
        });

        test.each([
            ['every order', 0],
            ['the two rules', 8],
        ])('a level that pays only with the one after it is planned with it (%s)', async (_how, more) => {
            const none = Array.from({ length: more }, (_, i) => ears(M, { id: `gear:none_${i}` }));
            const run = (...rooms) => plan({ offers: [...none, ...rooms], sells: { [EARS]: 0 } }, rich);
            const pair = await run(barn(15 * M), third(2 * M));
            expect(idsOf(pair.steps)).toEqual(['room:dairy_barn:2', 'room:dairy_barn:3']);
            expect(pair).toMatchObject({ status: 'plan', notPaidBack: [] });
            expect(pair.gain.sellable.mid).toBeCloseTo(2 * EARNS - 17 * M, 0);
            // The player may stop after the first of them
            expect(pair.steps[0].group).not.toBe('next');
            expect(pair.nextHeld).toBe('not-alone');
            // Not even together
            const neither = await run(barn(18 * M), third(12 * M));
            expect(neither).toMatchObject({ status: 'not-paid-back', steps: [] });
            expect(apart(neither)).toEqual([
                ['room:dairy_barn:2', 18 * M, 18 * M - EARNS],
                ['room:dairy_barn:3', 12 * M, 30 * M - 2 * EARNS],
            ]);
            // Only the second is too dear
            const first = await run(barn(10 * M), third(20 * M));
            expect(idsOf(first.steps)).toEqual(['room:dairy_barn:2']);
            expect(first.status).toBe('plan');
            expect(apart(first)).toEqual([['room:dairy_barn:3', 20 * M, 20 * M - EARNS]]);
        });

        test("one that pays at the player's own prices only stays in the plan, in no green", async () => {
            const pricings = [{ id: 'player' }, { id: 'worse', saleCut: 0.15 }];
            const cut = await plan({ offers: [barn(14 * M)] }, { ...rich, pricings });
            // 15% off 14.4M: below the price, and net worth still says 12.2M
            expect(cut).toMatchObject({ status: 'no-clear-gain', gain: { clear: false }, notPaidBack: [] });
            expect(cut.gain.netWorth.low).toBeGreaterThan(12 * M);
            expect(cut.steps[0]).toMatchObject({ paysBack: false, group: 'later', doubts: ['crosses-zero'] });
        });

        test('one out of reach, or with no price, is not among them', async () => {
            const far = await plan({ offers: [barn(1e12)] }, rich);
            expect(far).toMatchObject({ status: 'out-of-reach', notPaidBack: [] });
            const unpriced = barn(1, { cost: { coins: null, known: false, lines: [] } });
            const result = await plan({ offers: [unpriced] }, rich);
            expect(result).toMatchObject({ status: 'purchases-unpriced', notPaidBack: [] });
        });
    });

    test('a plan that only other income carries is doubted when that may be nothing', async () => {
        // 100k an hour; the necklace takes 20M, brings nothing back and adds 35%
        const game = {
            offers: [neck(20 * M)],
            adds: { [NECK]: 0.35 },
            base: { [MILKING]: 100_000 },
            sells: { [NECK]: 0 },
        };
        const income = (low, high = 10 * M) => ({ value: 10 * M, low, high, from: 'history' });
        const poor = { coins: 0 };
        const sure = await plan(game, { state: account({ ...poor, otherIncomePerDay: income(10 * M) }) });
        expect(sure).toMatchObject({ status: 'plan', nextHeld: null });
        const result = await plan(game, { state: account({ ...poor, otherIncomePerDay: income(0) }) });
        // 70.2M against the 72M of carrying on
        expect(result.gain.netWorth.low).toBeCloseTo(-1.8 * M, 0);
        expect(result.gain.netWorth.mid).toBeGreaterThan(0);
        expect(result).toMatchObject({ status: 'no-clear-gain', nextHeld: 'no-clear-gain' });
        expect(result.steps[0]).toMatchObject({ group: 'later', paysBack: false, doubts: ['crosses-zero'] });
        expect(result.steps[0].worth.low).toBeCloseTo(-1.8 * M, 0);
        // Worse prices and less income are tried together: either alone leaves it ahead, and both do not
        const both = { ...game, adds: { [NECK]: 0.36 }, offers: [neck(17 * M)] };
        const pricings = [{ id: 'player' }, { id: 'worse', saleCut: 0.15 }];
        const typed = (value) => ({ value, low: value, high: value, from: 'typed' });
        const statusAt = async (otherIncomePerDay, prices) =>
            (await plan(both, { state: account({ ...poor, otherIncomePerDay }), pricings: prices })).status;
        expect(await statusAt(typed(10 * M), pricings)).toBe('plan');
        expect(await statusAt(income(0), pricings.slice(0, 1))).toBe('plan');
        expect(await statusAt(income(0), pricings)).toBe('no-clear-gain');
        // Never reached when less comes in
        const far = { ...game, offers: [neck(100 * M)], sells: { [NECK]: 100 * M } };
        const late = await plan(far, { state: account({ ...poor, otherIncomePerDay: income(0) }) });
        expect(late.steps[0].doubts).toContain('not-reached');
        expect(late.steps[0].day.high).toBeNull();
        expect(late.nextHeld).not.toBeNull();
    });

    test('a close call that comes first does not hide a sound step behind it', async () => {
        // The close call stays first: the other depends on it, so it is not moved ahead as the surer bargain
        const offers = [ears(M), neck(5 * M, { after: `gear:${EARS}` })];
        const sells = { [EARS]: 0.9 * M, [NECK]: 4.5 * M };
        const pricings = [{ id: 'player' }, { id: 'worse', saleCut: 0.15 }];
        const result = await plan({ offers, sells, adds: { [EARS]: 0.0002, [NECK]: 0.1 } }, { pricings });
        expect(result.steps.map(({ id, group, doubts }) => [id, group, doubts])).toEqual([
            [`gear:${EARS}`, 'later', ['crosses-zero']],
            [`gear:${NECK}`, 'next', []],
        ]);
        expect(result.nextHeld).toBeNull();
    });

    test('a sound step of a plan with no clear gain is not "next"', async () => {
        const offers = [ears(M), neck(100 * M)];
        const sells = { [EARS]: M, [NECK]: 100 * M };
        const pricings = [{ id: 'player' }, { id: 'worse', saleCut: 0.15 }];
        const game = { offers, sells, adds: { [EARS]: 0.0015, [NECK]: 0.02 } };
        const result = await plan(game, { pricings, state: account({ coins: 101 * M }) });
        const sound = result.steps.find(({ id }) => id === `gear:${EARS}`);
        expect(sound).toMatchObject({ doubts: [], paysBack: true });
        expect(result).toMatchObject({ status: 'no-clear-gain', nextHeld: 'no-clear-gain' });
        expect(result.steps.some(({ group }) => group === 'next')).toBe(false);
    });

    test('worse prices turn the plan into a loss: no clear gain, a close call, nothing "next"', async () => {
        // 1.44M earned: enough for the 1.36M a sale loses, not for 15% less on it
        const game = { offers: [neck()], adds: { [NECK]: 0.002 } };
        const pricings = [{ id: 'player' }, { id: 'worse', saleCut: 0.15 }];
        const result = await plan(game, { pricings });
        expect(result).toMatchObject({ status: 'no-clear-gain', nextHeld: 'no-clear-gain' });
        expect(result.gain.clear).toBe(false);
        expect(result.gain.netWorth.mid).toBeGreaterThan(0);
        expect(result.gain.netWorth.low).toBeLessThan(0);
        expect(result.steps[0]).toMatchObject({ group: 'later', doubts: ['crosses-zero'] });
    });

    test('what is not worth it once a buff has ended is a close call', async () => {
        const buff = (flatBoost, typeHrid = '/buff_types/efficiency') => ({
            what: 'Scroll',
            endsAt: TAKEN_AT + 3_600_000,
            actionTypes: [MILKING],
            buffs: [{ typeHrid, flatBoost }],
        });
        const base = account();
        const withBuffs = (...expiring) => account({ ambient: { ...base.ambient, expiring } });
        const game = { offers: [neck()], adds: { [NECK]: 0.002 } };
        const held = await plan(game, { state: withBuffs(buff(0.14)) });
        expect(held.ending).toHaveLength(1);
        expect(held.steps[0].doubts).toEqual(['buffs']);
        expect(held).toMatchObject({ status: 'no-clear-gain', nextHeld: 'no-clear-gain', buffsTried: true });

        const strong = { offers: [neck()], adds: { [NECK]: 0.1 } };
        expect((await plan(strong, { state: withBuffs(buff(0.14)) })).nextHeld).toBeNull();
        const odd = await plan(strong, { state: withBuffs(buff(0.14, '/buff_types/processing')) });
        expect(odd.steps[0].doubts).toEqual(['buff-unknown']);
        expect(odd).toMatchObject({ status: 'no-clear-gain', gain: { clear: false }, buffsTried: false });
        expect(odd.gain.sellable.low).toBeGreaterThan(0);
        expect(odd.buffsUntried.map(({ what }) => what)).toEqual(['Scroll']);
        expect(odd.nextHeld).toBe('buff-unknown');
        // No buffs in the row: it cannot be taken off, so it is not passed over
        const bare = await plan(strong, { state: withBuffs({ ...buff(0), buffs: [] }) });
        expect(bare.steps[0].doubts).toEqual(['buff-unknown']);
        // A room that pays 6M back out of 7.2M, and would not at what is left without the buff. Its cost still counts
        // in net worth, so only the coins say so
        const room = { offers: [barn(6 * M)], base: { [MILKING]: 500_000 } };
        const early = { ...buff(0.3), endsAt: TAKEN_AT + 3_600_000 };
        const lost = await plan(room, { state: withBuffs(early) });
        expect(lost.steps[0]).toMatchObject({ paysBack: false, doubts: ['buffs'], group: 'later' });
        expect(lost.steps[0].sellable).toMatchObject({ mid: expect.closeTo(1.2 * M, 0) });
        expect(lost.gain).toMatchObject({ clear: false });
        expect(lost.gain.sellable.low).toBeLessThan(0);
        expect(lost.gain.netWorth.low).toBeGreaterThan(0);
        expect((await plan(room)).steps[0]).toMatchObject({ doubts: [], group: 'next' });
        const afterEnd = { ...buff(0.14), endsAt: TAKEN_AT + (HOURS + 1) * 3_600_000 };
        expect((await plan(strong, { state: withBuffs(afterEnd) })).ending).toEqual([]);
    });

    test('a buff that ends is tried at every set of prices and every income, in every figure', async () => {
        const base = account();
        const expiring = [
            {
                what: 'Seal',
                endsAt: TAKEN_AT + 3_600_000,
                actionTypes: [MILKING],
                buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.3 }],
            },
        ];
        const pricings = [{ id: 'player' }, { id: 'worse', saleCut: 0.15 }];
        const game = {
            offers: [neck(5 * M)],
            adds: { [NECK]: 0.1 },
            base: { [MILKING]: 100_000 },
            sells: { [NECK]: 0 },
        };
        const state = account({ coins: 20 * M, ambient: { ...base.ambient, expiring } });
        const result = await plan(game, { state, pricings });
        // An hour with the buff and 719 without, at 15% less, for 5M
        const low = 10_000 * 0.85 * (1 + 719 / 1.3) - 5 * M;
        expect(low).toBeLessThan(0);
        expect(result.gain.netWorth).toMatchObject({ low: expect.closeTo(low, 0), mid: expect.closeTo(2.2 * M, 0) });
        expect(result.gain.sellable.low).toBeCloseTo(low, 0);
        expect(result.days.at(-1).lead.low).toBeCloseTo(low, 0);
        expect(result.steps[0]).toMatchObject({ paysBack: false, doubts: ['buffs'], group: 'later' });
        expect(result.steps[0].worth.low).toBeCloseTo(low, 0);
        expect(result).toMatchObject({ status: 'no-clear-gain', nextHeld: 'no-clear-gain', buffsTried: true });
        // Either alone is fine
        expect((await plan(game, { state })).steps[0].group).toBe('next');
        const calm = await plan(game, { state: account({ coins: 20 * M }), pricings });
        expect(calm).toMatchObject({ status: 'plan', buffsTried: false });
        expect(calm.steps[0].group).toBe('next');

        // Bought two days later with no other income: still paid back with the buff, no longer without it
        const income = { value: 10 * M, low: 0, high: 10 * M, from: 'history' };
        const slow = (ambient) => account({ coins: 0, otherIncomePerDay: income, ...ambient });
        const tight = { ...game, adds: { [NECK]: 0.08 } };
        const lasting = await plan(tight, { state: slow({}) });
        expect(lasting).toMatchObject({ status: 'plan' });
        const ending = await plan(tight, { state: slow({ ambient: { ...base.ambient, expiring } }) });
        expect(ending).toMatchObject({ status: 'no-clear-gain' });
        expect(ending.steps[0].doubts).toEqual(['buffs']);
    });

    /** Two sets of prices: under `run` of the second, `other` is what the game says */
    const twoPrices = (one, other) => {
        let now = one;
        const adapters = Object.fromEntries(
            Object.keys(one).map((name) => [
                name,
                typeof one[name] === 'function' ? (...args) => now[name](...args) : one[name],
            ])
        );
        const run = (fn) => {
            now = other;
            try {
                return fn();
            } finally {
                now = one;
            }
        };
        return { adapters, pricings: [{ id: 'player' }, { id: 'other', run }] };
    };

    test('prices that disagree on what comes first leave nothing "next"', async () => {
        const offers = [neck(40 * M), ears(40 * M)];
        const sells = { [NECK]: 36 * M, [EARS]: 36 * M };
        const { adapters, pricings } = twoPrices(
            gameOf({ offers, sells, adds: { [NECK]: 0.8, [EARS]: 0.3 } }),
            gameOf({ offers, sells, adds: { [NECK]: 0.3, [EARS]: 0.8 } })
        );
        const state = account({ coins: 40 * M });
        const result = await planRoadmap(state, adapters, { horizonHours: 240, pricings });
        expect(result).toMatchObject({ status: 'plan', nextHeld: 'prices-disagree' });
        expect(result.steps.every(({ group }) => group !== 'next')).toBe(true);
        const alone = await planRoadmap(state, adapters, { horizonHours: 240 });
        expect(alone.nextHeld).toBeNull();
    });

    test('a step other prices do not offer is priced again there, and doubted when nothing can', async () => {
        const adds = { [NECK]: 0.1 };
        const reprice = vi.fn((purchase) => purchase);
        const offered = gameOf({ offers: [neck()], adds, reprice });
        const missing = gameOf({ offers: [], adds, reprice });
        const again = twoPrices(offered, missing);
        const known = await planRoadmap(account(), again.adapters, { horizonHours: HOURS, pricings: again.pricings });
        expect(reprice).toHaveBeenCalledTimes(1);
        expect(known.steps[0]).toMatchObject({ doubts: [], group: 'next' });

        const never = twoPrices(gameOf({ offers: [neck()], adds }), gameOf({ offers: [], adds }));
        const gone = await planRoadmap(account(), never.adapters, { horizonHours: HOURS, pricings: never.pricings });
        expect(gone.steps[0].doubts).toEqual(['not-priced']);
        expect(gone.steps[0].worth.low).toBeNull();
        expect(gone.steps[0].day.high).toBeNull();
        expect(gone.nextHeld).not.toBeNull();
    });

    test('a step too dear to reach under other prices has no last day', async () => {
        const pricings = [{ id: 'player' }, { id: 'worse', gearPrice: () => 1e12 }];
        const result = await plan({ offers: [neck()], adds: { [NECK]: 0.1 } }, { pricings });
        expect(result.steps[0].doubts).toEqual(['not-reached']);
        expect(result.steps[0].day).toEqual({ low: 0, mid: 0, high: null });
        expect(result.steps[0].netCost.low).toBeNull();
    });

    test('other income moves the bands and the days, and an unsure one leaves a range', async () => {
        const game = { offers: [neck(34 * M)], adds: { [NECK]: 0.5 }, sells: { [NECK]: 34 * M } };
        const state = account({ otherIncomePerDay: { value: 24 * M, low: 0, high: 48 * M, from: 'history' } });
        const result = await plan(game, { state });
        const end = result.days.at(-1).carry;
        expect([end.low, end.mid, end.high].map((value) => Math.round(value / M))).toEqual([720, 1440, 2160]);
        // 24M short, at 1M, 2M and 3M an hour
        const { low, mid, high } = result.steps[0].day;
        expect([low, mid, high].map((day) => Math.round(day * 24))).toEqual([8, 12, 24]);
    });
});

// --- What is not counted -------------------------------------------------------------------------------------------

describe('what is said not to be counted', () => {
    const kinds = ({ notCounted }) => notCounted.map(({ kind }) => kind);

    test("the adapter's own list, upgrade crafts, and a sale cut taken off the profit", async () => {
        const game = {
            offers: [neck()],
            adds: { [NECK]: 0.1 },
            rate: { countsUpgradeCrafts: true },
            notCounted: () => [{ kind: 'belt' }, { kind: 'missingDrink', itemHrid: item('wisdom_tea') }],
        };
        const pricings = [{ id: 'player' }, { id: 'worse', saleCut: 0.1 }];
        expect(kinds(await plan(game, { pricings }))).toEqual(['belt', 'missingDrink', 'upgradeCrafts', 'saleCut']);
        const known = { ...game, rate: { salesPerHour: 2 * M } };
        expect(kinds(await plan(known, { pricings }))).not.toContain('saleCut');
    });
});

// --- The live game -------------------------------------------------------------------------------------------------

describe('the live adapters', () => {
    test('owned gear: what a scheduled skill gets something from, once a piece, belts left alone', () => {
        const state = deepFreeze({
            ...buildHardAccounts().talismanBelt,
            items: [
                ...buildHardAccounts().talismanBelt.items,
                { itemHrid: item(NECK), enhancementLevel: 0, count: 2 },
                { itemHrid: item(EARS), enhancementLevel: 3, count: 1 },
                { itemHrid: item('crimson_shears'), enhancementLevel: 0, count: 1 },
                { itemHrid: item('arcane_bow'), enhancementLevel: 0, count: 1 },
                { itemHrid: item('milk'), enhancementLevel: 0, count: 500 },
            ],
        });
        const rows = liveAdapters().ownedGear(state);
        expect(rows.map((row) => [row.itemHrid, row.enhancementLevel, row.slot, row.actionTypes])).toEqual([
            [item('burble_brush'), 3, at('milking_tool'), [MILKING]],
            [item(NECK), 0, at('neck'), [MILKING]],
            [item(EARS), 3, at('earrings'), [MILKING]],
        ]);
        expect(rows[0].requires).toEqual([{ skillHrid: '/skills/milking', level: 35 }]);
    });

    test('gear is counted at the bid when the player sells at the ask, and at nothing without one', () => {
        vi.spyOn(config, 'getSettingValue').mockImplementation((id, fallback) =>
            id === 'profitCalc_pricingMode' ? 'hybrid' : fallback
        );
        const book = vi.spyOn(marketAPI, 'getPrice').mockReturnValue({ ask: 312 * M, bid: 162 * M });
        const piece = { itemHrid: item(NECK), enhancementLevel: 5 };
        const { salePrice } = liveAdapters();
        expect(livePricings().map(({ run = (fn) => fn() }) => run(() => salePrice(piece)))).toEqual(
            Array(3).fill(162 * M)
        );
        book.mockReturnValue({ ask: 153 * M, bid: null });
        expect(salePrice(piece)).toBeNull();
    });

    test('a piece is priced again under the rules it was offered by: a lone bid or an estimate is no offer', async () => {
        const book = vi.spyOn(marketAPI, 'getPrice');
        const costAt = (price, pricing) => {
            book.mockReturnValue(price);
            return livePricings()[pricing].run((...args) => liveAdapters().reprice(neck(), ...args)).cost;
        };
        expect(costAt({ ask: 7 * M, bid: 5 * M }, 1)).toMatchObject({ coins: 7 * M, known: true });
        expect(costAt({ ask: 7 * M, bid: 5 * M }, 1).lines).toMatchObject([{ side: 'market', unitPrice: 7 * M }]);
        expect(costAt({ ask: null, bid: 5 * M }, 1)).toEqual({ coins: null, known: false, lines: [] });
        expect(costAt(null, 1)).toEqual({ coins: null, known: false, lines: [] });
    });

    test('a piece that cannot be traded has no sale price', () => {
        expect(liveAdapters().salePrice({ itemHrid: item('gatherer_cape_refined'), enhancementLevel: 5 })).toBeNull();
    });

    test('three sets of prices: gear at the dearer of its price and its traded average, a shop price as it is', () => {
        const traded = vi.spyOn(marketAPI, 'getTradedAverage');
        const [player, instant, worse] = livePricings();
        expect([player.id, instant.id, worse.id]).toEqual(['player', 'instant', 'worse']);
        expect(instant.run(() => 7)).toBe(7);
        expect(worse.saleCut).toBe(SALE_CUT);
        const line = { itemHrid: item(NECK), enhancementLevel: 2, unitPrice: 100, side: 'ask' };
        traded.mockReturnValue(130);
        expect(worse.gearPrice(line)).toBe(130);
        expect(traded).toHaveBeenCalledWith(item(NECK), 2);
        expect(worse.gearPrice({ ...line, side: 'shop' })).toBe(100);
        traded.mockReturnValue(80);
        expect(worse.gearPrice(line)).toBe(100);
        traded.mockReturnValue(null);
        expect(worse.gearPrice(line)).toBe(100);
    });
});
