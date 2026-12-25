/**
 * Which market volumes a set of goals asks for, and that asking for fewer changes nothing.
 *
 * Bounding every rate by what the market absorbs took one paced request per item, over two minutes of them. The
 * plans now ask about the rates they read. The reference throughout is a context whose whole ranking was bounded,
 * which is what every pricing used to do.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ character: 'char1', actionDetailMap: {}, onProfit: null, stock: [] }));
const market = vi.hoisted(() => ({ fetched: 12345, version: 0, factor: 1 }));
const settings = vi.hoisted(() => ({}));
const history = vi.hoisted(() => ({ asked: [], perDay: {}, onAsk: null, source: 'mooket2', enabled: true }));

vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => {
    const original = await importOriginal();
    const { default: api } = await import('../market/mooket/market-history-api.js');
    return { ...original, marketHistoryAPI: () => api };
});
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => false,
        getSettingValue: (_key, fallback) => fallback,
        settingsMap: settings,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ actionDetailMap: game.actionDetailMap, itemDetailMap: {} }),
        getSkills: () => [
            { skillHrid: '/skills/milking', level: 50, experience: 0 },
            { skillHrid: '/skills/foraging', level: 50, experience: 0 },
        ],
        getInventory: () => [],
        getHouseRoomLevel: () => 0,
        getItemDetails: () => null,
        getCurrentCharacterId: () => game.character,
        getCurrentCharacterGameMode: () => 'standard',
        getActionDrinkSlots: () => [],
        getEquipment: () => new Map(),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: { ready: Promise.resolve(true), get: async (_key, _store, fallback = null) => fallback },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        isLoaded: () => true,
        fetch: async () => {},
        get lastFetchTimestamp() {
            return market.fetched;
        },
        get priceVersion() {
            return market.version;
        },
    },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { getSnapshotDrinksForSkill: () => null, getSnapshotForSkill: () => null },
}));
vi.mock('./combat-rates.js', () => ({ loadCombatRates: async () => ({ rates: [], best: null, status: {} }) }));
vi.mock('../actions/gathering-profit.js', () => ({
    calculateGatheringProfit: async (hrid) => {
        game.onProfit?.(hrid);
        const { item, loss, price: quoted } = game.actionDetailMap[hrid].fixture;
        const price = quoted * market.factor;
        return {
            profitPerHour: loss ? -1 : price * 100,
            revenuePerHour: price * 100,
            excludeSellTax: true,
            marketTax: 0,
            baseOutputs: [{ itemHrid: item, name: item, itemsPerHour: 100, priceEach: price }],
        };
    },
}));
vi.mock('../actions/production-profit.js', () => ({ calculateProductionProfit: async () => null }));
vi.mock('../alchemy/alchemy-rankings.js', () => ({ alchemyGoldRatesSliced: async () => game.stock }));
vi.mock('../market/mooket/market-history-api.js', () => ({
    default: {
        fetchHistory: async (itemHrid) => {
            if (!history.enabled) return null;
            history.asked.push(itemHrid);
            await history.onAsk?.(itemHrid);
            const perDay = itemHrid in history.perDay ? history.perDay[itemHrid] : history.perDay.default;
            if (perDay === null) return [];
            const now = Math.floor(Date.now() / 1000);
            return Array.from({ length: 30 }, (_, day) => ({
                time: now - (29 - day) * 86_400,
                a: 1,
                b: 1,
                p: 1,
                v: perDay,
            }));
        },
        currentSource: () => ({ key: history.source, hasVolume: true }),
        cooldownRemainingMs: () => 0,
        get enabled() {
            return history.enabled;
        },
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPriceAgeString: () => 'a moment ago',
}));
const house = vi.hoisted(() => ({ asked: [], fail: false, onAsk: null }));
vi.mock('../../utils/house-cost-calculator.js', () => ({
    initialize: async () => {},
    calculateCumulativeCost: async (roomHrid, from, to) => {
        house.asked.push(`${roomHrid} ${from}-${to}`);
        house.onAsk?.();
        if (house.fail) throw new Error('no cost');
        return { coins: 1_000_000, materials: [], totalValue: 1_000_000 };
    },
    getItemName: (hrid) => hrid,
}));
vi.mock('../crafting-plan/crafting-plan-calculator.js', () => ({
    getGourmetBonus: () => 0,
    computeBestCraftingPlan: () => null,
}));
vi.mock('../../utils/experience-calculator.js', () => ({
    includeUpgradeCrafts: (experience) => experience,
    upgradeCraftsNote: () => '',
    calculateExpPerHour: (hrid) => ({
        expPerHour: 1000 + game.actionDetailMap[hrid].fixture.price,
        modifiedXP: 10,
        actionTime: 1,
        totalEfficiency: 0,
        actionsPerHour: 100,
    }),
    calculateMultiLevelProgress: () => ({ actionsNeeded: 1000, timeNeeded: 36_000 }),
}));

const { buildPlannerContext, planWithVolumes } = await import('./goal-planner-context.js');
const { applyLiquidityLimits, resetLiquidityCache } = await import('./market-liquidity.js');
const { planGoals } = await import('./goal-planner.js');

const PER_SKILL = 40;
const GOLD = { id: 'gold', type: 'gold', amount: 5_000_000, createdAt: 1 };
const MILKING = { id: 'milk', type: 'skill', skillHrid: '/skills/milking', targetLevel: 60, createdAt: 1 };
const FORAGING = { id: 'forage', type: 'skill', skillHrid: '/skills/foraging', targetLevel: 60, createdAt: 1 };

/** Every rate and every training margin bounded before any plan is made, as each pricing used to do */
async function planWithEverythingBounded(goals) {
    resetLiquidityCache();
    const context = await buildPlannerContext();
    const volumes = context._volumes;
    volumes.noteRatesRead(0);
    volumes.noteTrainingRead(Object.keys(game.actionDetailMap));
    for (;;) {
        const step = await volumes.next(() => {});
        if (step.done) break;
        volumes.noteRatesRead(0);
    }
    const { plans } = await planWithVolumes(() => goals, context);
    return { plans: withoutClock(plans), context };
}

/** The plans over a ranking bounded in one sweep by the market module alone, none of the planner's own bounding */
async function planOverOneSweep(goals) {
    resetLiquidityCache();
    const context = await buildPlannerContext();
    const { rates } = await applyLiquidityLimits(context.goldRates());
    return withoutClock(planGoals(goals, { ...context, goldRates: () => rates }));
}

/** A held stack that sells for `goldPerHour` until its `gold` is gone */
const heldStack = (name, goldPerHour, gold) => ({
    actionHrid: '/actions/alchemy/coinify',
    itemHrid: `/items/${name}`,
    label: `Coinify ${name}`,
    goldPerHour,
    kind: 'alchemy',
    sustainable: { gold, goldPerUnit: gold / 10, units: 10, unitLabel: name, verb: 'Coinify' },
    sells: [{ itemHrid: `/items/${name}`, name, unitsPerHour: 100 }],
});

const withoutClock = (plans) => plans.map(({ computedAt: _computedAt, ...plan }) => plan);

beforeEach(() => {
    game.character = 'char1';
    game.onProfit = null;
    game.stock = [];
    Object.assign(market, { fetched: 12345, version: 0, factor: 1 });
    delete settings.profitCalc_pricingMode;
    game.actionDetailMap = {};
    for (const skill of ['milking', 'foraging']) {
        for (let n = 1; n <= PER_SKILL; n += 1) {
            const hrid = `/actions/${skill}/${n}`;
            game.actionDetailMap[hrid] = {
                hrid,
                name: `${skill} ${n}`,
                type: `/action_types/${skill}`,
                levelRequirement: { skillHrid: `/skills/${skill}`, level: 1 },
                experienceGain: { skillHrid: `/skills/${skill}`, value: 10 },
                // Two of each price: ties keep the order the providers gave them
                fixture: { price: Math.ceil(n / 2) * 10, item: `/items/${skill}_${n}` },
            };
        }
    }
    history.asked = [];
    history.onAsk = null;
    history.source = 'mooket2';
    history.enabled = true;
    history.perDay = { default: 1_000_000 };
    resetLiquidityCache();
});

describe('the volumes a plan asks for', () => {
    test('a coin goal asks about the top of the ranking and says what bounding all of it says', async () => {
        // The four best-paying outputs barely trade, so what the plan uses is lower down
        for (const item of ['milking_39', 'milking_40', 'foraging_39', 'foraging_40']) {
            history.perDay[`/items/${item}`] = 24;
        }
        const context = await buildPlannerContext();
        const { plans } = await planWithVolumes(() => [GOLD], context);
        const asked = history.asked.length;

        const reference = await planWithEverythingBounded([GOLD]);
        expect(withoutClock(plans)).toEqual(reference.plans);
        expect(plans[0].steps[0].details.rate.goldPerHour).toBe(19_000);
        expect(asked).toBeLessThanOrEqual(18);
        expect(history.asked.length - asked).toBe(2 * PER_SKILL);
    });

    test('a listed alternative that barely trades is cut, though the method above it covers the goal', async () => {
        // Quoted third and fourth; what replaces them in the list was quoted below them
        for (const item of ['foraging_39', 'foraging_40', 'milking_37']) history.perDay[`/items/${item}`] = 24;
        const { plans } = await planWithVolumes(() => [GOLD], await buildPlannerContext());

        const listed = plans[0].steps[0].details.alternatives.map((rate) => rate.actionHrid);
        expect(listed).not.toContain('/actions/foraging/39');
        expect(withoutClock(plans)).toEqual(await planOverOneSweep([GOLD]));
    });

    test('a goal that runs through more stacks than it lists has every one of them bounded', async () => {
        game.stock = Array.from({ length: 9 }, (_, n) => heldStack(`stack_${n}`, 100_000 - n * 1000, 200_000));
        history.perDay['/items/stack_6'] = 24;
        history.perDay['/items/stack_7'] = 1200;
        const first = { ...GOLD, amount: 1_500_000 };
        // Alone, and then with a goal below it that finds those stacks spent
        for (const goals of [[first], [first, { ...GOLD, id: 'second', amount: 1_600_000 }]]) {
            resetLiquidityCache();
            const { plans } = await planWithVolumes(() => goals, await buildPlannerContext());
            expect(plans[0].steps[0].details.legs.length).toBeGreaterThan(5);
            expect(withoutClock(plans)).toEqual(await planOverOneSweep(goals));
        }
    });

    test('a coin goal nothing can fill reads, and asks about, the whole ranking', async () => {
        history.perDay = { default: 24 };
        for (const action of Object.values(game.actionDetailMap)) action.fixture.price /= 10;
        const context = await buildPlannerContext();
        const goals = [{ ...GOLD, amount: 1e12 }];
        const { plans } = await planWithVolumes(() => goals, context);

        expect(new Set(history.asked).size).toBe(2 * PER_SKILL);
        expect(withoutClock(plans)).toEqual((await planWithEverythingBounded(goals)).plans);
    });

    test('a skill goal asks about the training it lists, not about another skill', async () => {
        history.perDay = { default: 240 };
        const context = await buildPlannerContext();
        const goals = [GOLD, MILKING, FORAGING];
        const { plans } = await planWithVolumes(() => goals, context);

        expect(withoutClock(plans)).toEqual((await planWithEverythingBounded(goals)).plans);
        const [best] = context.xpRates('/skills/milking');
        expect(best.saleCapPerHour).toBeGreaterThan(0);
        expect(best.saleCapPerHour).toBeLessThan(best.saleProceedsPerHour);
    });

    test('a rate whose own volume is unknown is marked, as it was when everything was asked', async () => {
        history.perDay['/items/milking_39'] = null;
        const context = await buildPlannerContext();
        const { plans } = await planWithVolumes(() => [GOLD], context);

        expect(plans[0].steps[0].details.rate.limits.map((limit) => limit.kind)).toContain('unmeasured');
        expect(withoutClock(plans)).toEqual((await planWithEverythingBounded([GOLD])).plans);
    });

    test('a market that answers nothing is asked about everything before the panel says so', async () => {
        history.perDay = { default: null };
        const context = await buildPlannerContext();
        await planWithVolumes(() => [GOLD], context);

        expect(new Set(history.asked).size).toBe(2 * PER_SKILL);
        expect(context.rateNotes.join(' ')).toContain('Market volume is not being checked');
    });

    test('a volume only the training turns up does not unsay that no rate was checked', async () => {
        // Milking 1 loses money, so it is trained but never earns: its milk is asked about by the training alone
        history.perDay = { default: null, '/items/milking_1': 240 };
        game.actionDetailMap['/actions/milking/1'].fixture.loss = true;
        const context = await buildPlannerContext();
        await planWithVolumes(() => [GOLD, MILKING], context);

        expect(history.asked).toContain('/items/milking_1');
        expect(context.rateNotes.join(' ')).toContain('Market volume is not being checked');
        expect(context.goldRates().some((rate) => rate.limits?.length)).toBe(false);
    });

    test('planning again on the same prices asks only about what a new goal reads', async () => {
        const context = await buildPlannerContext();
        await planWithVolumes(() => [GOLD], context);
        history.asked = [];

        const again = await planWithVolumes(() => [GOLD], { ...context, gold: 5 });
        expect(history.asked).toEqual([]);
        expect(again.asked).toBe(false);

        const goals = [GOLD, { ...GOLD, id: 'big', amount: 1e9 }, FORAGING];
        const { plans } = await planWithVolumes(() => goals, context);
        expect(withoutClock(plans)).toEqual((await planWithEverythingBounded(goals)).plans);
    });

    test('a character change while the market is asked stops the asking and gives no plans', async () => {
        const context = await buildPlannerContext();
        history.onAsk = () => {
            game.character = 'char2';
        };
        const planned = await planWithVolumes(() => [GOLD], context, { gone: () => game.character !== 'char1' });

        expect(planned).toBeNull();
        // One batch was already on its way; nothing followed it
        expect(history.asked.length).toBeLessThanOrEqual(6);
    });
});

describe('a house goal that joins while the market is asked', () => {
    const DAIRY = { id: 'h1', type: 'house', roomHrid: '/house_rooms/dairy_barn', targetLevel: 3, createdAt: 1 };
    const GARDEN = { ...DAIRY, id: 'h2', roomHrid: '/house_rooms/garden' };

    beforeEach(() => {
        house.asked = [];
        house.fail = false;
    });

    test('is planned with its cost, not as one that could not be read', async () => {
        const goals = [GOLD, DAIRY];
        history.onAsk = () => {
            if (!goals.includes(GARDEN)) goals.push(GARDEN);
        };
        const { plans } = await planWithVolumes(() => goals, await buildPlannerContext());

        expect(plans).toHaveLength(3);
        expect(plans.flatMap((plan) => plan.warnings).join(' ')).not.toContain('could not be read');
        expect(house.asked).toEqual(['/house_rooms/dairy_barn 0-3', '/house_rooms/garden 0-3']);
        const fresh = await planWithVolumes(() => goals, await buildPlannerContext());
        expect(withoutClock(plans)).toEqual(withoutClock(fresh.plans));
    });

    test('one that cannot be priced says so, and is not asked for again every round', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        house.fail = true;
        const { plans } = await planWithVolumes(() => [GOLD, DAIRY], await buildPlannerContext());

        expect(plans[1].warnings.join(' ')).toContain('could not be read');
        expect(house.asked).toHaveLength(1);
        vi.restoreAllMocks();
    });
});

describe('the history source changing after a pricing', () => {
    const ADDED = { ...GOLD, id: 'big', amount: 1e12 };
    const goals = [GOLD, MILKING, ADDED];

    /** Price two goals, let `change` happen, add the third; and the same three priced afresh after the change */
    async function addedAfter(change) {
        history.perDay = { default: 240 };
        const context = await buildPlannerContext();
        await planWithVolumes(() => [GOLD, MILKING], context);
        change();
        const added = { ...context };
        const { plans } = await planWithVolumes(() => goals, added);
        const fresh = await buildPlannerContext();
        const reference = await planWithVolumes(() => goals, fresh);
        return { added, plans, fresh, reference };
    }

    test('turned off: no rate keeps a bound beside others that have none', async () => {
        const { added, plans, fresh, reference } = await addedAfter(() => (history.enabled = false));

        expect(added.goldRates()).toEqual(fresh.goldRates());
        expect(added.xpRates('/skills/milking')).toEqual(fresh.xpRates('/skills/milking'));
        expect(withoutClock(plans)).toEqual(withoutClock(reference.plans));
        expect(added.rateNotes.join(' ')).toContain('Market volume is not being checked');
    });

    test('another pool: every rate read is held to that pool', async () => {
        const { added, plans, reference } = await addedAfter(() => {
            history.source = 'other';
            history.perDay = { default: 2400 };
        });

        expect(withoutClock(plans)).toEqual(withoutClock(reference.plans));
        expect(added.xpRates('/skills/milking')[0].saleCapPerHour).toBeGreaterThan(0);
    });

    test('while the lookups run: the plans are made under the one that ends them', async () => {
        history.perDay = { default: 240 };
        history.onAsk = () => {
            // Past the first batch, whose rates are bounded by then
            if (history.asked.length < 10) return;
            history.source = 'other';
            history.perDay = { default: 2400 };
        };
        const { plans } = await planWithVolumes(() => goals, await buildPlannerContext());

        history.onAsk = null;
        const reference = await planWithVolumes(() => goals, await buildPlannerContext());
        expect(withoutClock(plans)).toEqual(withoutClock(reference.plans));
    });

    test('a route is measured again under it', async () => {
        history.perDay = { default: 240 };
        const context = await buildPlannerContext();
        const [bounded] = await context.routeRates('/skills/milking');
        expect(bounded.saleCapPerHour).toBeGreaterThan(0);

        history.enabled = false;
        const [open] = await context.routeRates('/skills/milking');
        expect(open.saleCapPerHour).toBeUndefined();
    });
});

describe('pricing gives the page its frames', () => {
    const busy = (ms) => {
        const until = performance.now() + ms;
        while (performance.now() < until);
    };

    test('a long run of calculations is broken up', async () => {
        game.onProfit = () => busy(2);
        let frames = 0;
        let counting = true;
        const frame = () => {
            frames += 1;
            if (counting) setTimeout(frame, 0);
        };
        setTimeout(frame, 0);
        await buildPlannerContext();
        counting = false;

        // 80 calculations of 2 ms each: about a dozen 12 ms slices, and none at all when it runs in one go
        expect(frames).toBeGreaterThan(3);
    });

    describe('when what it reads moves during a pause', () => {
        /** Every rate over its fixture price: one number when one price was used throughout */
        const factors = (rates) => [
            ...new Set(
                rates.map((rate) => rate.goldPerHour / 100 / game.actionDetailMap[rate.actionHrid].fixture.price)
            ),
        ];

        /** Run `change` after the calculation numbered `at`, and every `every` calculations from there */
        const during = (change, at = 7, every = Infinity) => {
            let calls = 0;
            game.onProfit = () => {
                calls += 1;
                busy(2);
                if (calls === at || (calls > at && (calls - at) % every === 0)) setTimeout(change, 0);
            };
            return () => calls;
        };

        test('prices: the whole ranking is at the new ones, and stamped with their time', async () => {
            const calls = during(() => Object.assign(market, { fetched: 99_999, version: 1, factor: 10 }));
            const context = await buildPlannerContext();

            expect(factors(context.goldRates())).toEqual([10]);
            expect(context.pricedAt).toBe(99_999);
            // Twice through, and no more
            expect(calls()).toBe(4 * PER_SKILL);
        });

        test('the pricing mode: the whole ranking is under the new one', async () => {
            during(() => {
                settings.profitCalc_pricingMode = { value: 'optimistic' };
                market.factor = 2;
            });
            expect(factors((await buildPlannerContext()).goldRates())).toEqual([2]);
        });

        test('prices that never stop moving end it after two repeats, under the older time', async () => {
            const calls = during(
                () => {
                    market.fetched += 1000;
                    market.version += 1;
                },
                7,
                10
            );
            const context = await buildPlannerContext();

            expect(calls()).toBe(3 * 2 * PER_SKILL);
            expect(context.pricedAt).toBeLessThan(market.fetched);
        });

        test('while the goals’ own costs are worked out: the ranking is made again with them', async () => {
            const goals = [GOLD, { id: 'h', type: 'house', roomHrid: '/house_rooms/dairy_barn', targetLevel: 3 }];
            house.onAsk = () => {
                house.onAsk = null;
                Object.assign(market, { version: 1, factor: 10 });
            };
            const context = await buildPlannerContext({ goalsNow: () => goals });
            expect(factors(context.goldRates())).toEqual([10]);
        });

        test('a pricing no longer wanted is not made again', async () => {
            const calls = during(() => (market.version += 1));
            await buildPlannerContext({ gone: () => true });
            expect(calls()).toBe(2 * PER_SKILL);
        });

        test('a route is measured again too', async () => {
            const context = await buildPlannerContext();
            during(() => Object.assign(market, { version: 1, factor: 10 }));
            expect(factors(await context.routeRates('/skills/milking'))).toEqual([10]);
        });
    });

    test('a character change during a pause abandons the pricing instead of mixing two characters', async () => {
        const seen = [];
        game.onProfit = () => {
            seen.push(game.character);
            busy(2);
        };
        setTimeout(() => (game.character = 'char2'), 0);

        await expect(buildPlannerContext()).rejects.toThrow('character changed');
        expect(seen).not.toContain('char2');
    });
});
