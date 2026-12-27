/**
 * The join between the game and the planner, tested at the join.
 *
 * `goal-planner.test.js` covers what the planner decides given rates;
 * `alchemy-rankings.test.js` and `combat-rates.test.js` cover what each
 * provider says. What is left — and what nothing else can catch — is the
 * *wiring*: that four sources of income end up in one ranked list, that a
 * provider with nothing to say leaves a note rather than a silence, and that
 * adding alchemy and combat did not quietly corrupt the per-action gold map the
 * experience rates read.
 *
 * Every calculator is mocked. This file is about plumbing, and a plumbing test
 * that also runs the profit calculators is a slow test of somebody else's file.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import config from '../../core/config.js';

const game = vi.hoisted(() => ({
    actionDetailMap: {},
    skills: [],
    inventory: [],
    itemDetailMap: {},
    drinkSlots: {},
    levelExperienceTable: null,
}));

/** The enhancing run the mocked calculator hands back, and the material prices; null run = no run */
const enh = vi.hoisted(() => ({ run: null, xp: 0, materials: {}, params: {}, path: null, protection: null }));

const loadout = vi.hoisted(() => ({ drinks: null, equipment: null }));

const rates = vi.hoisted(() => ({
    gathering: {},
    production: {},
    alchemy: [],
    combat: { rates: [], best: null, status: { note: null } },
    /** What each mocked provider was asked, so a test can see it was asked once */
    alchemyCalls: [],
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            actionDetailMap: game.actionDetailMap,
            itemDetailMap: game.itemDetailMap,
            levelExperienceTable: game.levelExperienceTable || [0, 1, 2],
        }),
        getItemDetails: () => null,
        getActionDetails: (hrid) => game.actionDetailMap[hrid] || null,
        getSkills: () => game.skills,
        getEquipment: () => new Map(),
        getInventory: () => game.inventory,
        getHouseRoomLevel: () => 0,
        getActionDrinkSlots: (actionType) => game.drinkSlots[actionType] || [],
    },
}));
// The saved-loadout store resolveActionContext consults; null = no saved loadout
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: {
        getSnapshotDrinksForSkill: () => loadout.drinks,
        getSnapshotForSkill: () => loadout.equipment,
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, fetch: async () => {}, lastFetchTimestamp: 12345 },
}));
vi.mock('../actions/gathering-profit.js', () => ({
    calculateGatheringProfit: async (hrid) => rates.gathering[hrid] || null,
}));
vi.mock('../actions/production-profit.js', () => ({
    calculateProductionProfit: async (hrid) => rates.production[hrid] || null,
}));
vi.mock('../alchemy/alchemy-rankings.js', () => ({
    alchemyGoldRatesSliced: async (options) => {
        rates.alchemyCalls.push(options);
        return rates.alchemy;
    },
}));
vi.mock('./combat-rates.js', () => ({ loadCombatRates: async () => rates.combat }));
const liquidity = vi.hoisted(() => ({
    measured: true,
    throttle: {},
    unmeasured: {},
    progress: null,
    gate: null,
    /** What each successive sweep reports, as the real one does: counts from zero, then null */
    sweeps: null,
    calls: 0,
    /** How long the history pool has left of a cool-down */
    cooldownMs: 0,
}));
// Bounding rates by market volume reaches a third-party history server, and what
// this file is about is which rates get ranked, not how fast they sell. The
// liquidity bound has its own tests; here it passes everything through and says
// it measured, so the "not being checked" note stays out of the note assertions.
vi.mock('./market-liquidity.js', () => ({
    volumeCooldownMs: () => liquidity.cooldownMs,
    // A test can thin an item's book with `liquidity.throttle[itemHrid] = share`; absent = unmeasured
    applyLiquidityLimits: async (rates, options) => {
        const sweep = liquidity.sweeps?.[liquidity.calls];
        liquidity.calls += 1;
        for (const progress of sweep || []) options?.onProgress?.(progress);
        // A test can have the sweep report progress, then wait, to look at what is heard meanwhile
        if (liquidity.progress) {
            options?.onProgress?.(liquidity.progress);
            await liquidity.gate;
        }
        return mockBounded(rates);
    },
    boundRates: async (rates, options) => {
        const sweep = liquidity.sweeps?.[liquidity.calls];
        liquidity.calls += 1;
        for (const progress of sweep || []) options?.onProgress?.(progress);
        if (liquidity.progress) {
            options?.onProgress?.(liquidity.progress);
            await liquidity.gate;
        }
        return mockBounded(rates).rates.map((rate) => ({ bounded: rate, marked: rate }));
    },
    needsVolumeLookup: () => true,
    anyVolumeMeasured: () => liquidity.measured,
    volumeSource: () => 'mooket2:true',
    liquidityShare: () => liquidity.share ?? 0.25,
}));
const mockBounded = (rates) => ({
    rates: rates.map((rate) => {
        const share = Math.min(1, ...(rate.sells || []).map((sold) => liquidity.throttle[sold.itemHrid] ?? 1));
        const bounded = share < 1 ? { ...rate, goldPerHour: rate.goldPerHour * share } : rate;
        // The real module marks a rate whose output went unmeasured while others were
        return (rate.sells || []).some((sold) => liquidity.unmeasured[sold.itemHrid])
            ? { ...bounded, limits: [{ kind: 'unmeasured', note: 'market volume not measured' }] }
            : bounded;
    }),
    measured: liquidity.measured,
});
const craft = vi.hoisted(() => ({ plan: null, calls: [] }));
vi.mock('../crafting-plan/crafting-plan-calculator.js', () => ({
    getGourmetBonus: () => 0,
    computeBestCraftingPlan: (...args) => {
        craft.calls.push(args);
        return craft.plan;
    },
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    calculateEnhancementPath: () => enh.path,
    getCheapestProtectionPrice: () => enh.protection,
    getEnhancementMaterialPrice: () => 0,
}));
vi.mock('../enhancement/enhancement-xp.js', () => ({
    calculateSuccessXP: () => enh.xp,
    calculateFailureXP: () => enh.xp,
}));
vi.mock('../../utils/enhancement-input-pricing.js', () => ({
    priceMaterial: (hrid) => enh.materials[hrid] ?? { price: null, unpriced: true, estimated: false, partial: false },
    priceMirror: () => ({ price: null, unpriced: true, estimated: false, partial: false }),
}));
vi.mock('../enhancement/enhancement-params-source.js', () => ({
    getTooltipEnhancementParams: () => ({ enhancingLevel: 1, houseLevel: 0 }),
    enhancementParamsFor: () => ({ enhancingLevel: 1, houseLevel: 0, ...enh.params }),
    describeEnhancementSource: () => ({ kind: 'own', detail: '' }),
}));
vi.mock('../../utils/house-cost-calculator.js', () => ({
    initialize: async () => {},
    calculateCumulativeCost: async () => null,
    getItemName: () => '',
}));
vi.mock('../../utils/enhancement-calculator.js', () => ({
    calculateEnhancement: () => enh.run,
    blessedMirrorChance: () => 0,
    mirrorLandingOdds: (usedMirror) => usedMirror.map(() => 1),
}));
vi.mock('../../utils/experience-calculator.js', async (importOriginal) => ({
    ...(await importOriginal()),
    calculateExpPerHour: () => ({
        expPerHour: 1000,
        modifiedXP: 10,
        actionTime: 10,
        totalEfficiency: 0,
        actionsPerHour: 360,
    }),
    // A flat climb: 100 completions of 10 s each, whatever the levels
    calculateMultiLevelProgress: () => ({ actionsNeeded: 360, timeNeeded: 3600 }),
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
}));

/**
 * The reservation ledger, doubled at the seam the context uses it through.
 * `utils/inventory-reservations.test.js` owns the arithmetic; what matters here
 * is that the context passes the asking goal's own owner id, so a goal is never
 * deducted from itself.
 */
const reservations = vi.hoisted(() => ({ claims: {}, calls: [] }));
vi.mock('../../utils/inventory-reservations.js', () => ({
    onReservationsChanged: () => () => {},
    reservationsEnabled: () => false,
    effectiveInventory: (itemHrid, level, { excludeOwner, held } = {}) => {
        reservations.calls.push({ itemHrid, excludeOwner, held });
        let elsewhere = 0;
        for (const [owner, byItem] of Object.entries(reservations.claims)) {
            if (owner === excludeOwner) continue;
            elsewhere += byItem[itemHrid] || 0;
        }
        return Math.max(0, held - elsewhere);
    },
    shortfallNote: (short, itemHrid, level, { excludeOwner } = {}) =>
        excludeOwner === 'goal:mine' ? '' : `${short} short — reserved`,
}));

const { buildPlannerContext, planWithVolumes, gatheringSells, goalNames } = await import('./goal-planner-context.js');

/** Goals that between them read the whole ranking and train both skills the fixtures sell from */
const EVERY_READER = [
    { type: 'gold', amount: 1e15 },
    { type: 'skill', skillHrid: '/skills/cooking', targetLevel: 200 },
    { type: 'skill', skillHrid: '/skills/milking', targetLevel: 200 },
];

/**
 * A priced context whose rates have met the market's volume, as the panel's have by the time it draws.
 * @param {Object} [options] - As {@link planWithVolumes}
 * @returns {Promise<Object>} The context
 */
async function boundedContext(options) {
    const context = await buildPlannerContext();
    await planWithVolumes(() => EVERY_READER, context, options);
    return context;
}

/**
 * A combat provider result with one zone.
 * @param {number} goldPerHour - What the zone pays
 * @param {Object} [extra] - Extra fields on the rate
 * @returns {Object} What `loadCombatRates` would return
 */
function combat(goldPerHour, extra = {}) {
    const rate = {
        actionHrid: '/actions/combat/fly',
        label: 'Fly Zone T2 — from your all-zones run 3d ago',
        goldPerHour,
        kind: 'combat',
        ...extra,
    };
    return { rates: [rate], best: rate, status: { note: null } };
}

beforeEach(() => {
    reservations.claims = {};
    reservations.calls = [];
    liquidity.measured = true;
    liquidity.throttle = {};
    liquidity.unmeasured = {};
    game.actionDetailMap = {
        '/actions/milking/cow': {
            type: '/action_types/milking',
            name: 'Milk a Cow',
            levelRequirement: { skillHrid: '/skills/milking', level: 1 },
            experienceGain: { skillHrid: '/skills/milking', value: 10 },
        },
        '/actions/cooking/stew': {
            type: '/action_types/cooking',
            name: 'Cook Stew',
            levelRequirement: { skillHrid: '/skills/cooking', level: 1 },
            experienceGain: { skillHrid: '/skills/cooking', value: 20 },
        },
        '/actions/alchemy/transmute': {
            type: '/action_types/alchemy',
            name: 'Transmute',
            experienceGain: { skillHrid: '/skills/alchemy', value: 30 },
        },
    };
    game.skills = [
        { skillHrid: '/skills/milking', level: 50, experience: 0 },
        { skillHrid: '/skills/cooking', level: 50, experience: 0 },
        { skillHrid: '/skills/alchemy', level: 50, experience: 0 },
    ];
    game.inventory = [];
    game.itemDetailMap = {};
    game.drinkSlots = {};
    game.levelExperienceTable = null;
    loadout.drinks = null;
    loadout.equipment = null;

    rates.gathering = { '/actions/milking/cow': { profitPerHour: 100_000 } };
    rates.production = { '/actions/cooking/stew': { profitPerHour: 50_000 } };
    rates.alchemy = [];
    rates.combat = { rates: [], best: null, status: { note: null } };
    rates.alchemyCalls = [];
    enh.run = null;
    enh.path = null;
    enh.protection = null;
    enh.xp = 0;
    enh.materials = {};
});

describe('gatheringSells', () => {
    test('a Processing run sells the Cheese it makes and only the Milk it keeps', () => {
        // Shaped as gathering-profit.js returns it
        const profit = {
            baseOutputs: [{ itemHrid: '/items/milk', name: 'Milk', itemsPerHour: 1000 }],
            processingConversions: [
                {
                    rawItemHrid: '/items/milk',
                    processedItemHrid: '/items/cheese',
                    rawItem: 'Milk',
                    processedItem: 'Cheese',
                    conversionsPerHour: 100,
                    rawConsumedPerHour: 200,
                },
            ],
        };
        expect(gatheringSells(profit)).toEqual([
            { itemHrid: '/items/milk', name: 'Milk', unitsPerHour: 800 },
            { itemHrid: '/items/cheese', name: 'Cheese', unitsPerHour: 100 },
        ]);
    });

    test('without Processing it is the drop table', () => {
        expect(
            gatheringSells({
                baseOutputs: [
                    { itemHrid: '/items/egg', name: 'Egg', itemsPerHour: 50 },
                    { itemHrid: '/items/wheat', name: 'Wheat', itemsPerHour: 0 },
                ],
            })
        ).toEqual([{ itemHrid: '/items/egg', name: 'Egg', unitsPerHour: 50 }]);
    });
});

describe('goalNames', () => {
    test('names an item from the game data with nothing priced', () => {
        game.itemDetailMap = { '/items/cheese_sword': { name: 'Cheese Sword' } };
        expect(goalNames.itemName('/items/cheese_sword')).toBe('Cheese Sword');
        expect(goalNames.skillName('/skills/cooking')).toBe('Cooking');
    });

    test('an item the game data does not have still reads as words', () => {
        expect(goalNames.itemName('/items/cheese_sword')).toBe('Cheese Sword');
        expect(goalNames.houseRoomName('/house_rooms/dairy_barn')).toBe('Dairy Barn');
    });
});

describe('goldRates — four providers, one ranking', () => {
    test('carries the market snapshot time, not the time the context was built', async () => {
        const context = await buildPlannerContext();

        expect(context.pricedAt).toBe(12345);
        // The note is saved with the plan, so an age in it would be wrong by the next visit
        expect(context.pricingNote).toBe('Costs move with the book — re-price before committing.');
    });

    test('ranks alchemy against gathering and production on the one number', async () => {
        rates.alchemy = [
            { actionHrid: '/actions/alchemy/transmute', label: 'Transmute Ore', goldPerHour: 400_000, kind: 'alchemy' },
        ];

        const context = await buildPlannerContext();
        const ranked = context.goldRates();

        expect(ranked.map((rate) => rate.kind)).toEqual(['alchemy', 'gathering', 'production']);
        expect(ranked[0].label).toBe('Transmute Ore');
    });

    test('combat joins the same ranking and wins when it wins', async () => {
        rates.alchemy = [
            { actionHrid: '/actions/alchemy/transmute', label: 'Transmute Ore', goldPerHour: 400_000, kind: 'alchemy' },
        ];
        rates.combat = combat(2_100_000);

        const context = await buildPlannerContext();
        const [best] = context.goldRates();

        expect(best.kind).toBe('combat');
        expect(best.label).toContain('all-zones run 3d ago');
    });

    test('alchemy that loses to milking sorts below it rather than being hidden', async () => {
        rates.alchemy = [
            { actionHrid: '/actions/alchemy/transmute', label: 'Transmute Ore', goldPerHour: 1_000, kind: 'alchemy' },
        ];

        const context = await buildPlannerContext();
        expect(context.goldRates().map((rate) => rate.kind)).toEqual(['gathering', 'production', 'alchemy']);
    });

    test('a provider with nothing to offer simply is not in the list', async () => {
        const context = await buildPlannerContext();
        expect(context.goldRates().map((rate) => rate.kind)).toEqual(['gathering', 'production']);
    });

    test('a production action the character currently cannot start (Artisan Tea) is not ranked', async () => {
        // Level 50 clears the bare requirement of 45 by 5 — but the character's real,
        // currently-active Artisan Tea raises the requirement by 6, not the level.
        game.actionDetailMap['/actions/cooking/stew'].levelRequirement = { skillHrid: '/skills/cooking', level: 45 };
        game.itemDetailMap['/items/artisan_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/action_level', flatBoost: 6 }] },
        };
        game.drinkSlots['/action_types/cooking'] = [{ itemHrid: '/items/artisan_tea' }];
        game.inventory = [{ itemHrid: '/items/artisan_tea', count: 5 }];

        const context = await buildPlannerContext();
        expect(context.goldRates().map((rate) => rate.actionHrid)).not.toContain('/actions/cooking/stew');
    });

    test('the alchemy ranking is told which market fetch it is pricing against', async () => {
        await buildPlannerContext();
        expect(rates.alchemyCalls).toEqual([{ priceStamp: 12345 }]);
    });
});

describe('a cost that could not be priced is not a cost of zero', () => {
    test('a production margin with an unpriceable material is dropped, not quoted', async () => {
        rates.production = {
            '/actions/cooking/stew': {
                profitPerHour: 7_400_000_000,
                materialCosts: [{ itemHrid: '/items/truffle', missingPrice: true }],
            },
        };

        const context = await buildPlannerContext();
        expect(context.goldRates().map((rate) => rate.kind)).toEqual(['gathering']);
        expect(context.rateNotes[0]).toContain('no market listing');
    });

    test('and the experience rates lose its gold with it, rather than inheriting a fantasy', async () => {
        rates.production = {
            '/actions/cooking/stew': {
                profitPerHour: 7_400_000_000,
                materialCosts: [{ itemHrid: '/items/truffle', missingPrice: true }],
            },
        };

        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        // Unknown, not free
        expect(cooking.goldPerHour).toBeNull();
        expect(cooking.goldKnown).toBe(false);
    });

    test('an unpriceable drink costs a gathering rate its place too', async () => {
        rates.gathering = {
            '/actions/milking/cow': { profitPerHour: 100_000, drinkCosts: [{ missingPrice: true }] },
        };

        const context = await buildPlannerContext();
        expect(context.goldRates().map((rate) => rate.kind)).toEqual(['production']);
    });

    test('a missing output price is conservative, so the rate is kept', async () => {
        // `hasMissingPrices` would be true here; only the cost side is fatal
        rates.production = {
            '/actions/cooking/stew': { profitPerHour: 50_000, hasMissingPrices: true, materialCosts: [{}] },
        };

        const context = await buildPlannerContext();
        expect(context.goldRates().map((rate) => rate.kind)).toEqual(['gathering', 'production']);
        expect(context.rateNotes).toEqual([]);
    });

    test('an output valued at its own craft cost is not an income, and does not make training pay', async () => {
        // Shaped as profit-calculator.js returns it when the output has no market price: revenue is the
        // recipe's full input cost, while the margin's material bill is Artisan-reduced and Gourmet copies
        // come free, so the difference reads as profit nobody can sell for
        rates.production = {
            '/actions/cooking/stew': {
                profitPerHour: 900_000,
                outputPriceMissing: true,
                outputPriceEstimated: true,
                hasMissingPrices: false,
                materialCosts: [{ itemHrid: '/items/egg', missingPrice: false }],
            },
        };

        const context = await buildPlannerContext();
        expect(context.goldRates().map((rate) => rate.kind)).toEqual(['gathering']);
        expect(context.rateNotes.join(' ')).toContain('craft cost');
        const [cooking] = context.xpRates('/skills/cooking');
        expect(cooking.goldPerHour).toBeNull();
        expect(cooking.goldKnown).toBe(false);
    });

    test('gathering and production say they have no ceiling, since they have none', async () => {
        const context = await buildPlannerContext();
        for (const rate of context.goldRates()) {
            expect(rate.sustainable).toEqual({ unbounded: true });
        }
    });
});

describe('rateNotes — what the panel says about a provider', () => {
    test('carries the combat provider’s note when there is no saved run', async () => {
        rates.combat = { rates: [], best: null, status: { note: 'Combat is not ranked — run an all-zones sim.' } };

        const context = await buildPlannerContext();
        expect(context.rateNotes).toEqual(['Combat is not ranked — run an all-zones sim.']);
    });

    test('carries a staleness note alongside the rates it is about', async () => {
        rates.combat = combat(2_100_000);
        rates.combat.status.note = 'Combat rates are from an all-zones run 9d ago — over a week old.';

        const context = await buildPlannerContext();
        expect(context.goldRates()).toHaveLength(3);
        expect(context.rateNotes[0]).toContain('9d ago');
    });

    test('says nothing when every provider is happy', async () => {
        rates.combat = combat(2_100_000);
        const context = await buildPlannerContext();
        expect(context.rateNotes).toEqual([]);
    });

    test('says out loud when market volume could not be checked at all', async () => {
        // The pooled-history setting is off, or the server did not answer. A rate
        // here is then what its output is *worth*, which is not the same claim.
        rates.combat = combat(2_100_000);
        liquidity.measured = false;

        const context = await boundedContext();
        expect(context.rateNotes.join(' ')).toContain('Market volume is not being checked');
    });

    test('a provider that throws is reported rather than swallowed', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        rates.combat = null; // loadCombatRates resolves to null → reading .rates throws

        const context = await buildPlannerContext();
        expect(context.rateNotes).toEqual(['Combat could not be ranked — see the console.']);
        expect(context.goldRates().map((rate) => rate.kind)).toEqual(['gathering', 'production']);
        vi.restoreAllMocks();
    });
});

describe('the per-action gold map the experience rates read', () => {
    test('an experience rate is paired with its own action’s gold', async () => {
        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        expect(cooking.goldPerHour).toBe(50_000);
    });

    test('alchemy rates do not leak into it, since many of them share one action', async () => {
        rates.alchemy = [
            { actionHrid: '/actions/alchemy/transmute', label: 'Transmute Ore', goldPerHour: 400_000, kind: 'alchemy' },
            { actionHrid: '/actions/alchemy/transmute', label: 'Transmute Milk', goldPerHour: 7, kind: 'alchemy' },
        ];

        const context = await buildPlannerContext();
        const [alchemy] = context.xpRates('/skills/alchemy');

        // Not 7 — the worst of two rates against the same action is not what
        // transmuting pays, and it is what a naive map would have stored
        expect(alchemy.goldPerHour).toBe(0);
    });
});

describe('measureRates: false', () => {
    test('skips every provider, which is the point of it', async () => {
        const context = await buildPlannerContext({ measureRates: false });
        expect(context.goldRates()).toEqual([]);
        expect(context.rateNotes).toEqual([]);
        expect(rates.alchemyCalls).toEqual([]);
    });
});

describe('what one goal may plan against', () => {
    /**
     * @returns {Promise<Object>} A context over a bag holding 500 logs
     */
    async function contextOver500Logs() {
        game.inventory = [
            { itemHrid: '/items/log', itemLocationHrid: '/item_locations/inventory', enhancementLevel: 0, count: 500 },
        ];
        return buildPlannerContext();
    }

    test('with nothing claimed, `owned` is the bag', async () => {
        const context = await contextOver500Logs();
        expect(context.owned('/items/log', 'a')).toBe(500);
    });

    test('another goal’s claim comes off; the asking goal’s own does not', async () => {
        reservations.claims = { 'goal:mine': { '/items/log': 200 }, 'goal:other': { '/items/log': 300 } };
        const context = await contextOver500Logs();

        expect(context.owned('/items/log', 'mine')).toBe(200);
        expect(context.owned('/items/log', 'other')).toBe(300);
    });

    test('the ledger is asked with the goal’s own owner id and the bag count', async () => {
        const context = await contextOver500Logs();
        context.owned('/items/log', 'mine');

        expect(reservations.calls.at(-1)).toEqual({
            itemHrid: '/items/log',
            excludeOwner: 'goal:mine',
            held: 500,
        });
    });

    test('goals doing the same work are passed as owners too', async () => {
        const context = await contextOver500Logs();
        context.owned('/items/log', 'mine', ['same']);
        expect(reservations.calls.at(-1).excludeOwner).toEqual(['goal:mine', 'goal:same']);
        expect(context.reservationNote(5, '/items/log', 'mine', [])).toBe('');
    });

    test('an equipped or enhanced copy is not stock, as it never was', async () => {
        game.inventory = [
            { itemHrid: '/items/log', itemLocationHrid: '/item_locations/inventory', enhancementLevel: 0, count: 500 },
            { itemHrid: '/items/log', itemLocationHrid: '/item_locations/equipment', enhancementLevel: 0, count: 9 },
            { itemHrid: '/items/log', itemLocationHrid: '/item_locations/inventory', enhancementLevel: 3, count: 4 },
        ];
        const context = await buildPlannerContext();
        expect(context.owned('/items/log', 'mine')).toBe(500);
    });

    test('the visibility line is asked under the goal’s own owner id too', async () => {
        const context = await contextOver500Logs();
        expect(context.reservationNote(120, '/items/log', 'mine')).toBe('');
        expect(context.reservationNote(120, '/items/log', 'other')).toBe('120 short — reserved');
    });
});

describe('a training rate whose coins include crafting the upgrade item', () => {
    test('its XP, time and completions are of that same hour', async () => {
        game.actionDetailMap['/actions/cooking/stew'].experienceGain = { skillHrid: '/skills/cooking', value: 10 };
        rates.production = {
            '/actions/cooking/stew': {
                profitPerHour: -18_000,
                upgradeChainCrafted: true,
                upgradeChainActions: [{ actionHrid: '/actions/cooking/stew', crafts: 1 }],
                actionsPerHour: 180,
                efficiencyMultiplier: 1,
            },
        };
        const own = { expPerHour: 1000, modifiedXP: 10, actionTime: 10, actionsPerHour: 360 };

        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        // The mocked action has no multiplier of its own, so the craft adds nothing here but its time
        expect(cooking.actionsPerHour).toBe(180);
        expect(cooking.actionTime).toBe(20);
        expect(cooking.countsUpgradeCrafts).toBe(true);
        // -100 a completion, not -50 as over the 360 the action alone would finish
        expect(cooking.goldPerHour / cooking.actionsPerHour).toBe(-100);

        rates.production['/actions/cooking/stew'].upgradeChainCrafted = false;
        const [bought] = (await buildPlannerContext()).xpRates('/skills/cooking');
        expect(bought).toMatchObject({ xpPerHour: own.expPerHour, xpPerAction: own.modifiedXP, actionTime: 10 });
        expect(bought.countsUpgradeCrafts).toBeUndefined();
    });
});

describe('training rates keep the signed margin the rankings drop', () => {
    test('a fully priced loss is carried as a negative rate, and stays out of the rankings', async () => {
        rates.production = { '/actions/cooking/stew': { profitPerHour: -50_000, materialCosts: [{}] } };

        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        expect(cooking.goldPerHour).toBe(-50_000);
        expect(cooking.goldKnown).toBe(true);
        expect(context.goldRates().map((rate) => rate.kind)).toEqual(['gathering']);
    });

    test('a genuine zero margin is a known zero', async () => {
        rates.production = { '/actions/cooking/stew': { profitPerHour: 0 } };

        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        expect(cooking.goldPerHour).toBe(0);
        expect(cooking.goldKnown).toBe(true);
    });

    test('a positive margin is carried as before', async () => {
        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        expect(cooking.goldPerHour).toBe(50_000);
        expect(cooking.goldKnown).toBe(true);
    });

    test('a loss with an unpriced material is unknown, not a quoted loss', async () => {
        rates.production = {
            '/actions/cooking/stew': { profitPerHour: -1, materialCosts: [{ missingPrice: true }] },
        };

        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        expect(cooking.goldPerHour).toBeNull();
        expect(cooking.goldKnown).toBe(false);
    });

    test('an action the calculator returned nothing for is unknown, not free', async () => {
        rates.production = {};

        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        expect(cooking.goldPerHour).toBeNull();
        expect(cooking.goldKnown).toBe(false);
    });

    test('a non-finite margin is unknown', async () => {
        rates.production = { '/actions/cooking/stew': { profitPerHour: NaN } };

        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        expect(cooking.goldKnown).toBe(false);
    });
});

describe('a crafted piece’s prerequisite carries the start bonuses of the quoted craft', () => {
    afterEach(() => {
        craft.plan = null;
    });

    test('acquire prices the buy-or-craft plan on the profit pricing mode, not a pinned ask', async () => {
        craft.plan = { strategy: 'craft', totalCost: 100, unitCost: 100, actionHrid: '/actions/cooking/stew' };
        const spy = vi.spyOn(config, 'getSettingValue');
        try {
            for (const mode of ['conservative', 'optimistic', 'patientBuy']) {
                spy.mockImplementation((key, fallback) => (key === 'profitCalc_pricingMode' ? mode : fallback));
                craft.calls.length = 0;
                const context = await buildPlannerContext();
                context.acquire('/items/stew');
                // A profit-mode name (never the raw 'ask') is what sends each leg through the profit buy side
                expect(craft.calls[0][2]).toBe(mode);
            }
        } finally {
            spy.mockRestore();
        }
    });

    test('Artisan Tea raises the requirement the planner checks, as it does the crafted price', async () => {
        game.actionDetailMap['/actions/cooking/stew'].levelRequirement = { skillHrid: '/skills/cooking', level: 10 };
        game.itemDetailMap['/items/artisan_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/action_level', flatBoost: 6 }] },
        };
        game.drinkSlots['/action_types/cooking'] = [{ itemHrid: '/items/artisan_tea' }];
        game.inventory = [{ itemHrid: '/items/artisan_tea', count: 5 }];
        craft.plan = { strategy: 'craft', totalCost: 100, unitCost: 100, actionHrid: '/actions/cooking/stew' };

        const context = await buildPlannerContext();
        expect(context.acquire('/items/stew').requires).toEqual([
            { skillHrid: '/skills/cooking', level: 10, teaSkillLevelBonus: 0, actionLevelBonus: 6 },
        ]);

        // A level-1 recipe is still gated once the tea raises it
        game.actionDetailMap['/actions/cooking/stew'].levelRequirement = { skillHrid: '/skills/cooking', level: 1 };
        const low = await buildPlannerContext();
        expect(low.acquire('/items/stew').requires).toHaveLength(1);

        // Without the tea, a level-1 recipe gates nothing, as before
        game.drinkSlots['/action_types/cooking'] = [];
        const bare = await buildPlannerContext();
        expect(bare.acquire('/items/stew').requires).toEqual([]);
    });
});

describe('training rates carry the drink bonuses the start rule needs', () => {
    test('Artisan Tea Action Level bonus rides on the rate apart from the raw requirement', async () => {
        game.actionDetailMap['/actions/cooking/stew'].levelRequirement = { skillHrid: '/skills/cooking', level: 45 };
        game.itemDetailMap['/items/artisan_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/action_level', flatBoost: 6 }] },
        };
        game.drinkSlots['/action_types/cooking'] = [{ itemHrid: '/items/artisan_tea' }];
        game.inventory = [{ itemHrid: '/items/artisan_tea', count: 5 }];

        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        expect(cooking.requiredLevel).toBe(45);
        expect(cooking.actionLevelBonus).toBe(6);
        expect(cooking.teaSkillLevelBonus).toBe(0);
    });

    test('a skill-level tea is a different field from an Action Level tea', async () => {
        game.itemDetailMap['/items/cooking_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/cooking_level', flatBoost: 3 }] },
        };
        game.drinkSlots['/action_types/cooking'] = [{ itemHrid: '/items/cooking_tea' }];
        game.inventory = [{ itemHrid: '/items/cooking_tea', count: 5 }];

        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        expect(cooking.teaSkillLevelBonus).toBe(3);
        expect(cooking.actionLevelBonus).toBe(0);
    });
});

describe('training rates carry completions per hour', () => {
    test('the margin and the completions it was measured over travel together', async () => {
        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        expect(cooking.actionsPerHour).toBe(360);
        expect(cooking.goldPerHour).toBe(50_000);
    });
});

describe('training rates carry the per-hour drink bill inside the margin', () => {
    test('gathering reports it as drinkCostPerHour', async () => {
        rates.gathering = { '/actions/milking/cow': { profitPerHour: 100_000, drinkCostPerHour: 7_000 } };

        const context = await buildPlannerContext();
        const [milking] = context.xpRates('/skills/milking');
        expect(milking.drinkCostPerHour).toBe(7_000);
        expect(milking.goldPerHour).toBe(100_000);
    });

    test('production reports it as totalTeaCostPerHour', async () => {
        rates.production = { '/actions/cooking/stew': { profitPerHour: -50_000, totalTeaCostPerHour: 9_000 } };

        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        expect(cooking.drinkCostPerHour).toBe(9_000);
        expect(cooking.goldPerHour).toBe(-50_000);
    });

    test('a result with no drink field has none to split out', async () => {
        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        expect(cooking.drinkCostPerHour).toBe(0);
    });
});

describe('training rates carry the cost of starting one completion', () => {
    test('production carries one action of materials, as the ranking does', async () => {
        rates.production = { '/actions/cooking/stew': { profitPerHour: -1000, totalMaterialCost: 100_000 } };

        const context = await buildPlannerContext();
        const [cooking] = context.xpRates('/skills/cooking');
        expect(cooking.upfrontCost).toBe(100_000);
        expect(context.xpRates('/skills/cooking')[0].upfrontCost).toBe(
            (await buildPlannerContext()).xpRates('/skills/cooking')[0].upfrontCost
        );
    });

    test('the ranking and the training rate agree on the same recipe', async () => {
        rates.production = { '/actions/cooking/stew': { profitPerHour: 50_000, totalMaterialCost: 2_500 } };

        const context = await buildPlannerContext();
        const ranked = context.goldRates().find((rate) => rate.kind === 'production');
        expect(ranked.upfrontCost).toBe(2_500);
        expect(context.xpRates('/skills/cooking')[0].upfrontCost).toBe(ranked.upfrontCost);
    });

    test('gathering consumes nothing', async () => {
        const context = await buildPlannerContext();
        expect(context.xpRates('/skills/milking')[0].upfrontCost).toBe(0);
    });
});

describe('which drinks count toward starting an action', () => {
    const artisan = () => {
        game.actionDetailMap['/actions/cooking/stew'].levelRequirement = { skillHrid: '/skills/cooking', level: 45 };
        game.itemDetailMap['/items/artisan_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/action_level', flatBoost: 6 }] },
        };
    };
    const levelTea = () => {
        // Level 50 is short of an action that needs 52; a +3 cooking tea would clear it
        game.actionDetailMap['/actions/cooking/stew'].levelRequirement = { skillHrid: '/skills/cooking', level: 52 };
        game.itemDetailMap['/items/cooking_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/cooking_level', flatBoost: 3 }] },
        };
    };
    const ranked = async () => (await buildPlannerContext()).goldRates().map((rate) => rate.actionHrid);

    test('an out-of-stock skill-level tea does not unlock a locked action', async () => {
        levelTea();
        game.drinkSlots['/action_types/cooking'] = [{ itemHrid: '/items/cooking_tea' }];
        game.inventory = [];

        expect(await ranked()).not.toContain('/actions/cooking/stew');
        const context = await buildPlannerContext();
        expect(context.xpRates('/skills/cooking')[0].teaSkillLevelBonus).toBe(0);
    });

    test('the same tea in stock does unlock it', async () => {
        levelTea();
        game.drinkSlots['/action_types/cooking'] = [{ itemHrid: '/items/cooking_tea' }];
        game.inventory = [{ itemHrid: '/items/cooking_tea', count: 2 }];

        expect(await ranked()).toContain('/actions/cooking/stew');
    });

    test('an out-of-stock Artisan Tea does not raise the requirement', async () => {
        artisan();
        game.drinkSlots['/action_types/cooking'] = [{ itemHrid: '/items/artisan_tea' }];
        game.inventory = [];

        expect(await ranked()).toContain('/actions/cooking/stew');
        const context = await buildPlannerContext();
        expect(context.xpRates('/skills/cooking')[0].actionLevelBonus).toBe(0);
    });

    test('a tea still running on its last cup counts even with the stack gone', async () => {
        artisan();
        game.drinkSlots['/action_types/cooking'] = [{ itemHrid: '/items/artisan_tea', isActive: true, duration: 60 }];
        game.inventory = [];

        expect(await ranked()).not.toContain('/actions/cooking/stew');
    });

    test('a saved loadout drink is honored the way the rate calculators honor it', async () => {
        artisan();
        // Nothing slotted right now; the saved loadout would auto-equip Artisan Tea
        game.drinkSlots['/action_types/cooking'] = [];
        loadout.drinks = [{ itemHrid: '/items/artisan_tea' }];
        game.inventory = [{ itemHrid: '/items/artisan_tea', count: 3 }];

        expect(await ranked()).not.toContain('/actions/cooking/stew');
        const context = await buildPlannerContext();
        expect(context.xpRates('/skills/cooking')[0].actionLevelBonus).toBe(6);
    });
});

describe('training margins are held to what the market absorbs', () => {
    const stew = {
        itemHrid: '/items/stew',
        totalItemsPerHour: 100,
        revenuePerHour: 100_000,
        marketTax: 4_000,
        profitPerHour: 56_000,
    };

    test('a thin-market output loses the proceeds of the units that cannot be sold', async () => {
        rates.production = { '/actions/cooking/stew': stew };
        liquidity.throttle['/items/stew'] = 0.25;

        const [cooking] = (await boundedContext()).xpRates('/skills/cooking');
        // 96k net proceeds, a quarter sells: 56k - 72k
        expect(cooking.goldPerHour).toBe(-16_000);
        expect(cooking.upfrontCost).toBe(0);
    });

    test('a loss-making craft does not improve when the book is thin', async () => {
        rates.production = { '/actions/cooking/stew': { ...stew, profitPerHour: -10_000 } };
        liquidity.throttle['/items/stew'] = 0.5;

        const [cooking] = (await boundedContext()).xpRates('/skills/cooking');
        expect(cooking.goldPerHour).toBe(-58_000);
    });

    test('a liquid output is unchanged', async () => {
        rates.production = { '/actions/cooking/stew': stew };

        const [cooking] = (await boundedContext()).xpRates('/skills/cooking');
        expect(cooking.goldPerHour).toBe(56_000);
    });

    test('missing volume data leaves the margin as the earning path leaves its rate', async () => {
        rates.production = { '/actions/cooking/stew': stew };
        liquidity.measured = false;

        const context = await boundedContext();
        expect(context.xpRates('/skills/cooking')[0].goldPerHour).toBe(56_000);
        expect(context.goldRates()[0].goldPerHour).toBe(100_000);
    });

    test('a gathering drop table is held the same way', async () => {
        rates.gathering = {
            '/actions/milking/cow': {
                baseOutputs: [{ itemHrid: '/items/milk', itemsPerHour: 200, priceEach: 500 }],
                revenuePerHour: 100_000,
                excludeSellTax: true,
                marketTax: 0,
                profitPerHour: 100_000,
            },
        };
        liquidity.throttle['/items/milk'] = 0.1;

        const context = await boundedContext();
        expect(context.xpRates('/skills/milking')[0].goldPerHour).toBe(10_000);
    });

    test('a capped rate carries its uncapped proceeds and hourly cap for the planner', async () => {
        rates.production = { '/actions/cooking/stew': stew };
        liquidity.throttle['/items/stew'] = 0.25;
        const [cooking] = (await boundedContext()).xpRates('/skills/cooking');
        expect(cooking.saleProceedsPerHour).toBe(96_000);
        expect(cooking.saleCapPerHour).toBe(24_000);

        liquidity.throttle = {};
        const [open] = (await boundedContext()).xpRates('/skills/cooking');
        expect(open.saleCapPerHour).toBeUndefined();
    });

    test('an output whose volume was not measured is flagged on the rate, not silently counted as free of a cap', async () => {
        rates.production = { '/actions/cooking/stew': stew };
        liquidity.unmeasured['/items/stew'] = true;

        const context = await boundedContext();
        const [quick] = context.xpRates('/skills/cooking');
        expect(quick.goldPerHour).toBe(56_000);
        expect(quick.saleUnmeasured).toBeTruthy();
        expect(quick.saleCapPerHour).toBeUndefined();

        // The same action measured when the pool answers is capped, and carries no flag
        delete liquidity.unmeasured['/items/stew'];
        liquidity.throttle['/items/stew'] = 0.25;
        const [route] = await (await buildPlannerContext()).routeRates('/skills/cooking');
        expect(route.saleUnmeasured).toBeUndefined();
        expect(route.saleCapPerHour).toBe(24_000);
    });

    test('the training step and its funding follow the capped margin', async () => {
        rates.production = { '/actions/cooking/stew': stew };
        game.skills = game.skills.map((skill) =>
            skill.skillHrid === '/skills/cooking' ? { ...skill, level: 1, experience: 0 } : skill
        );
        game.levelExperienceTable = [0, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 100_000_000];
        const goal = { type: 'skill', skillHrid: '/skills/cooking', targetLevel: 11 };

        const open = (await planWithVolumes(() => [goal], await buildPlannerContext())).plans[0];
        liquidity.throttle['/items/stew'] = 0.25;
        const thin = (await planWithVolumes(() => [goal], await buildPlannerContext())).plans[0];

        const goldOf = (plan) => plan.steps.find((step) => step.kind === 'train').goldDelta;
        expect(goldOf(thin)).toBeLessThan(goldOf(open));
        expect(thin.totals.netGold).toBeLessThan(open.totals.netGold);
    });

    test('a taxable bonus drop does not shrink the main output proceeds that get cut', async () => {
        // revenuePerHour is the main item only; marketTax also taxes 50k of bonus drops (4% of 150k)
        rates.production = {
            '/actions/cooking/stew': { ...stew, marketTax: 6_000, profitPerHour: 144_000 },
        };
        liquidity.throttle['/items/stew'] = 0.25;

        const [cooking] = (await boundedContext()).xpRates('/skills/cooking');
        // main proceeds 100k - 4k tax = 96k, a quarter sells: 144k - 72k
        expect(cooking.goldPerHour).toBe(72_000);
    });

    test('bonus tax above the main revenue still bounds the main output', async () => {
        rates.production = {
            '/actions/cooking/stew': {
                ...stew,
                totalItemsPerHour: 10,
                revenuePerHour: 1_000,
                marketTax: 5_000,
                profitPerHour: 90_000,
            },
        };
        liquidity.throttle['/items/stew'] = 0.5;

        const [cooking] = (await boundedContext()).xpRates('/skills/cooking');
        // 1k - 40 tax = 960 net, half unsold
        expect(cooking.goldPerHour).toBe(89_520);
    });

    test('a cheap output nets floor(price * 0.96) a unit: 100 at 6 net 500, not 576', async () => {
        rates.production = {
            '/actions/cooking/stew': {
                ...stew,
                totalItemsPerHour: 100,
                revenuePerHour: 600,
                marketTax: 100,
                profitPerHour: 90_000,
            },
        };
        liquidity.throttle['/items/stew'] = 0.5;

        const [cooking] = (await boundedContext()).xpRates('/skills/cooking');
        // half of the 500 net proceeds goes unsold
        expect(cooking.goldPerHour).toBe(89_750);
    });

    test('a production result that excluded the sell tax has untaxed main proceeds', async () => {
        rates.production = {
            '/actions/cooking/stew': { ...stew, marketTax: 0, excludeSellTax: true, profitPerHour: 100_000 },
        };
        liquidity.throttle['/items/stew'] = 0.5;

        const [cooking] = (await boundedContext()).xpRates('/skills/cooking');
        expect(cooking.goldPerHour).toBe(50_000);
    });

    test('a thin milk book does not cut the logs that still sell, and bonus drops survive', async () => {
        rates.gathering = {
            '/actions/milking/cow': {
                baseOutputs: [
                    { itemHrid: '/items/milk', itemsPerHour: 200, priceEach: 100 },
                    { itemHrid: '/items/log', itemsPerHour: 100, priceEach: 100 },
                ],
                // 30k of bonus drops sit in revenue but in no sold output
                revenuePerHour: 60_000,
                excludeSellTax: true,
                marketTax: 0,
                profitPerHour: 60_000,
            },
        };
        liquidity.throttle['/items/milk'] = 0.5;

        const context = await boundedContext();
        // Only milk's 20k is halved; logs and the 30k of bonus stay: 60k - 10k
        expect(context.xpRates('/skills/milking')[0].goldPerHour).toBe(50_000);
    });

    test('the hourly cap the planner charges covers only the outputs the book limits', async () => {
        rates.gathering = {
            '/actions/milking/cow': {
                baseOutputs: [
                    { itemHrid: '/items/milk', itemsPerHour: 200, priceEach: 100 },
                    { itemHrid: '/items/log', itemsPerHour: 100, priceEach: 100 },
                ],
                revenuePerHour: 30_000,
                excludeSellTax: true,
                marketTax: 0,
                profitPerHour: 30_000,
            },
        };
        liquidity.throttle['/items/milk'] = 0.5;

        const [milking] = (await boundedContext()).xpRates('/skills/milking');
        // Logs sell freely, so a climb that speeds up sells all of them: they carry no hourly cap. Counting their
        // 10k in both figures capped them at the starting pace
        expect(milking.saleProceedsPerHour).toBe(20_000);
        expect(milking.saleCapPerHour).toBe(10_000);
    });

    test('Processing: the thin processed item loses its own proceeds, not the raw milk', async () => {
        rates.gathering = {
            '/actions/milking/cow': {
                baseOutputs: [{ itemHrid: '/items/milk', itemsPerHour: 200, priceEach: 100 }],
                processingConversions: [
                    {
                        rawItemHrid: '/items/milk',
                        processedItemHrid: '/items/cheese',
                        rawConsumedPerHour: 50,
                        rawPriceEach: 100,
                        conversionsPerHour: 50,
                        processedPriceEach: 400,
                    },
                ],
                revenuePerHour: 35_000,
                excludeSellTax: true,
                marketTax: 0,
                profitPerHour: 35_000,
            },
        };
        liquidity.throttle['/items/cheese'] = 0.5;

        const context = await boundedContext();
        // 150 milk (15k) sells; 50 cheese (20k) is half unsold
        expect(context.xpRates('/skills/milking')[0].goldPerHour).toBe(25_000);
    });
});

describe('enhancing xp rates and the material bill', () => {
    const SWORD = '/items/cheese_sword';
    const CHEESE = '/items/cheese';
    beforeEach(() => {
        game.itemDetailMap = {
            [SWORD]: { name: 'Cheese Sword', itemLevel: 10, enhancementCosts: [{ itemHrid: CHEESE, count: 2 }] },
        };
        game.inventory = [
            { itemHrid: SWORD, itemLocationHrid: '/item_locations/inventory', enhancementLevel: 0, count: 1 },
        ];
        enh.run = {
            visitCounts: [10, 10, 10, 10, 10],
            successRates: [
                { actualRate: 50 },
                { actualRate: 50 },
                { actualRate: 50 },
                { actualRate: 50 },
                { actualRate: 50 },
            ],
            totalTime: 100,
            attempts: 50,
            perActionTime: 2,
        };
        enh.xp = 10;
        enh.params = {};
        enh.materials = {};
    });

    test('a fully priced material bill rates the item', async () => {
        enh.materials[CHEESE] = { price: 500, unpriced: false, estimated: false, partial: false };
        const context = await buildPlannerContext();
        expect(context.xpRates('/skills/enhancing')).toHaveLength(1);
    });

    test('the tea the bench drinks is in the hourly bill, with the teas to net held stock off', async () => {
        enh.materials[CHEESE] = { price: 500, unpriced: false, estimated: false, partial: false };
        enh.materials['/items/blessed_tea'] = { price: 1000, unpriced: false, estimated: false, partial: false };
        enh.params = { teas: { blessed: true }, drinkConcentration: 0 };
        game.drinkSlots['/action_types/enhancing'] = [
            { itemHrid: '/items/blessed_tea' },
            { itemHrid: '/items/wisdom_tea' },
        ];
        game.inventory.push(
            { itemHrid: '/items/blessed_tea', itemLocationHrid: '/item_locations/inventory', count: 50 },
            { itemHrid: '/items/wisdom_tea', itemLocationHrid: '/item_locations/inventory', count: 50 }
        );
        enh.materials['/items/wisdom_tea'] = { price: 200, unpriced: false, estimated: false, partial: false };

        const [rate] = (await buildPlannerContext()).xpRates('/skills/enhancing');
        const materialsPerHour = (2 * 500 * 3600) / 2;
        // 12 teas an hour each: blessed (listed once though flagged and equipped) and wisdom
        expect(rate.drinkCostPerHour).toBe(12 * 1000 + 12 * 200);
        expect(rate.goldPerHour).toBeCloseTo(-(materialsPerHour + 14_400), 6);
        expect(rate.teaBill).toEqual([
            { itemHrid: '/items/blessed_tea', perHour: 12, unitPrice: 1000 },
            { itemHrid: '/items/wisdom_tea', perHour: 12, unitPrice: 200 },
        ]);
    });

    test('the tea bill follows the saved enhancing loadout the XP side uses, not the current slots', async () => {
        enh.materials[CHEESE] = { price: 500, unpriced: false, estimated: false, partial: false };
        enh.materials['/items/wisdom_tea'] = { price: 200, unpriced: false, estimated: false, partial: false };
        enh.materials['/items/green_tea'] = { price: 9, unpriced: false, estimated: false, partial: false };
        const stock = (itemHrid) => ({ itemHrid, itemLocationHrid: '/item_locations/inventory', count: 50 });
        game.inventory.push(stock('/items/wisdom_tea'), stock('/items/green_tea'));
        // Slotted now: green tea. Saved loadout (what the XP prediction is built on): wisdom tea
        game.drinkSlots['/action_types/enhancing'] = [{ itemHrid: '/items/green_tea' }];
        loadout.drinks = [{ itemHrid: '/items/wisdom_tea' }];

        const [rate] = (await buildPlannerContext()).xpRates('/skills/enhancing');
        expect(rate.teaBill).toEqual([{ itemHrid: '/items/wisdom_tea', perHour: 12, unitPrice: 200 }]);
        expect(rate.drinkCostPerHour).toBe(2400);

        // An unpriced saved tea is flagged unknown rather than dropped
        delete enh.materials['/items/wisdom_tea'];
        const [bare] = (await buildPlannerContext()).xpRates('/skills/enhancing');
        expect(bare.teaBill).toEqual([{ itemHrid: '/items/wisdom_tea', perHour: 12, unitPrice: null }]);
    });

    test('drink concentration raises the teas drunk; an unpriced tea is flagged, not free', async () => {
        enh.materials[CHEESE] = { price: 500, unpriced: false, estimated: false, partial: false };
        enh.params = { teas: { ultraEnhancing: true }, drinkConcentration: 25 };

        const [rate] = (await buildPlannerContext()).xpRates('/skills/enhancing');
        expect(rate.teaBill).toEqual([{ itemHrid: '/items/ultra_enhancing_tea', perHour: 15, unitPrice: null }]);
        expect(rate.drinkCostPerHour).toBe(0);
    });

    test('a material priced by a partial craft bill leaves the candidate out, like an unpriced one', async () => {
        enh.materials[CHEESE] = { price: 500, unpriced: false, estimated: true, partial: true };
        const context = await buildPlannerContext();
        expect(context.xpRates('/skills/enhancing')).toEqual([]);
    });
});

describe('a run from a held copy that the optimiser did not protect', () => {
    const SWORD = '/items/cheese_sword';
    const optimiserPath = {
        xpPerHour: 0,
        optimalStrategy: {
            protectFrom: 0,
            usedMirror: false,
            baseCost: 100,
            expectedAttempts: 10,
            totalTime: 100,
            materialCost: 1000,
            protectionCost: 0,
            protectionCount: 0,
            totalCost: 1100,
            materialBill: [{ itemHrid: '/items/cheese', name: 'Cheese', count: 20, unitPrice: 50, kind: 'material' }],
        },
    };
    const heldRun = { attempts: 30, totalTime: 300, protectionCount: 4 };
    const bill = async () => {
        const context = await buildPlannerContext();
        return context.enhance({ itemHrid: SWORD, targetLevel: 5, startLevel: 3 });
    };

    beforeEach(() => {
        enh.path = optimiserPath;
        enh.run = heldRun;
    });

    test('a priced protection is costed and listed as a plain priced line', async () => {
        enh.protection = { price: 700, itemHrid: '/items/mirror_of_protection', partial: false };
        const run = await bill();
        expect(run.protectionCost).toBe(2800);
        const line = run.materialBill.find((entry) => entry.kind === 'protection');
        expect(line).toMatchObject({ itemHrid: '/items/mirror_of_protection', count: 4, unitPrice: 700 });
        expect(line.partial).toBeUndefined();
    });

    test('a protection nobody prices is a flagged unknown, not four free ones', async () => {
        enh.protection = { price: null, itemHrid: null, partial: false };
        const run = await bill();
        const line = run.materialBill.find((entry) => entry.kind === 'protection');
        expect(line).toMatchObject({ count: 4, unitPrice: 0, partial: true });
    });

    test('a protection priced by a partial craft bill is flagged, its figure a lower bound', async () => {
        enh.protection = { price: 300, itemHrid: '/items/mirror_of_protection', partial: true };
        const run = await bill();
        const line = run.materialBill.find((entry) => entry.kind === 'protection');
        expect(line).toMatchObject({ unitPrice: 300, partial: true });
    });

    test('a run that spends no protection adds no protection line', async () => {
        enh.run = { ...heldRun, protectionCount: 0 };
        const run = await bill();
        expect(run.materialBill.some((entry) => entry.kind === 'protection')).toBe(false);
    });
});

describe('route rates — every action of a skill, locked ones included', () => {
    const lockStew = () => {
        game.actionDetailMap['/actions/cooking/stew'].levelRequirement = { skillHrid: '/skills/cooking', level: 70 };
    };

    test('a locked action has no margin in the quick estimate but a priced one for a route', async () => {
        lockStew();
        rates.production = {
            '/actions/cooking/stew': { profitPerHour: -9_000, totalMaterialCost: 25, totalTeaCostPerHour: 1_200 },
        };
        const context = await buildPlannerContext();
        const [quick] = context.xpRates('/skills/cooking');
        expect(quick.goldKnown).toBe(false);

        const [route] = await context.routeRates('/skills/cooking');
        expect(route.actionHrid).toBe('/actions/cooking/stew');
        expect(route.goldPerHour).toBe(-9_000);
        expect(route.goldKnown).toBe(true);
        expect(route.drinkCostPerHour).toBe(1_200);
        expect(route.upfrontCost).toBe(25);
        expect(route.requiredLevel).toBe(70);
        // The level the efficiency inside the rate belongs to
        expect(route.measuredAtLevel).toBe(50);
    });

    test('an unpriced input stays unknown on a route, as in the quick estimate', async () => {
        lockStew();
        rates.production = {
            '/actions/cooking/stew': { profitPerHour: 5_000, materialCosts: [{ missingPrice: true }] },
        };
        const context = await buildPlannerContext();
        const [route] = await context.routeRates('/skills/cooking');
        expect(route.goldPerHour).toBeNull();
        expect(route.goldKnown).toBe(false);
    });

    test('an unlocked action reads the same margin both ways', async () => {
        rates.production = {
            '/actions/cooking/stew': { profitPerHour: -4_000, totalMaterialCost: 10, totalTeaCostPerHour: 300 },
        };
        const context = await buildPlannerContext();
        const [quick] = context.xpRates('/skills/cooking');
        const [route] = await context.routeRates('/skills/cooking');
        for (const field of ['goldPerHour', 'goldKnown', 'drinkCostPerHour', 'upfrontCost', 'xpPerHour']) {
            expect(route[field]).toEqual(quick[field]);
        }
    });

    test('an action type with no calculator (alchemy) is unknown on a route, free as before in the quick estimate', async () => {
        const context = await buildPlannerContext();
        const [quick] = context.xpRates('/skills/alchemy');
        expect(quick.goldPerHour).toBe(0);
        expect(quick.goldKnown).toBe(true);
        const [route] = await context.routeRates('/skills/alchemy');
        expect(route.actionHrid).toBe('/actions/alchemy/transmute');
        expect(route.goldPerHour).toBeNull();
        expect(route.goldKnown).toBe(false);
    });

    describe('progress while volumes are looked up', () => {
        const withSale = () => {
            rates.production = {
                '/actions/cooking/stew': {
                    profitPerHour: 1_000,
                    itemHrid: '/items/stew',
                    totalItemsPerHour: 10,
                    revenuePerHour: 5_000,
                },
            };
        };
        beforeEach(() => {
            liquidity.calls = 0;
        });
        afterEach(() => {
            liquidity.progress = null;
            liquidity.gate = null;
            liquidity.sweeps = null;
            liquidity.calls = 0;
            liquidity.cooldownMs = 0;
            liquidity.unmeasured = {};
            liquidity.measured = true;
        });

        test('volumes left unmeasured while the pool cools down name the moment to ask again', async () => {
            withSale();
            liquidity.unmeasured['/items/stew'] = true;
            liquidity.cooldownMs = 30_000;
            const before = Date.now();
            const context = await boundedContext();
            expect(context.volumeRetryAt).toBeGreaterThanOrEqual(before + 30_000);
            expect(context.volumeRetryAt).toBeLessThanOrEqual(Date.now() + 30_000);
        });

        test('nothing measured at all while the pool cools down names it too', async () => {
            withSale();
            liquidity.measured = false;
            liquidity.cooldownMs = 10_000;
            const context = await boundedContext();
            expect(context.volumeRetryAt).toBeGreaterThan(Date.now());
        });

        test('unmeasured volumes with the pool not cooling down (history off, a lone failure) wait for nothing', async () => {
            withSale();
            liquidity.unmeasured['/items/stew'] = true;
            liquidity.cooldownMs = 0;
            expect((await boundedContext()).volumeRetryAt).toBeNull();
        });

        test('a cool-down with every volume measured waits for nothing', async () => {
            withSale();
            liquidity.cooldownMs = 30_000;
            expect((await boundedContext()).volumeRetryAt).toBeNull();
        });

        test('a build that ranks nothing waits for nothing', async () => {
            liquidity.cooldownMs = 30_000;
            expect((await buildPlannerContext({ measureRates: false })).volumeRetryAt).toBeNull();
        });

        test('the second sweep carries on from the first’s count instead of starting over, and ends once', async () => {
            withSale();
            // The rates sweep looks up 2 volumes; the training margins then look up 3 more
            liquidity.sweeps = [
                [{ done: 1, total: 2 }, { done: 2, total: 2 }, null],
                [{ done: 1, total: 3 }, { done: 2, total: 3 }, { done: 3, total: 3 }, null],
            ];
            const heard = [];
            await boundedContext({ onProgress: (progress) => heard.push(progress) });
            expect(heard).toEqual([
                { done: 1, total: 2 },
                { done: 2, total: 2 },
                { done: 3, total: 5 },
                { done: 4, total: 5 },
                { done: 5, total: 5 },
                null,
            ]);
        });

        test('a sweep with nothing uncached reports nothing, and the one that follows counts from zero', async () => {
            withSale();
            liquidity.sweeps = [[], [{ done: 1, total: 1 }, null]];
            const heard = [];
            await boundedContext({ onProgress: (progress) => heard.push(progress) });
            expect(heard).toEqual([{ done: 1, total: 1 }, null]);
        });

        test('no lookups at all means no count and no closing null', async () => {
            withSale();
            liquidity.sweeps = [[], []];
            const heard = [];
            await boundedContext({ onProgress: (progress) => heard.push(progress) });
            expect(heard).toEqual([]);
        });

        test('a progress callback that throws does not stop the pricing', async () => {
            withSale();
            vi.spyOn(console, 'error').mockImplementation(() => {});
            liquidity.sweeps = [[{ done: 1, total: 1 }, null], []];
            const context = await boundedContext({
                onProgress: () => {
                    throw new Error('gone');
                },
            });
            expect(context.rateNotes).toBeDefined();
            vi.restoreAllMocks();
        });

        test('a pricing build hands the sweep its own callback', async () => {
            liquidity.progress = { done: 4, total: 9 };
            const heard = [];
            await boundedContext({ onProgress: (progress) => heard.push(progress) });
            expect(heard).toContainEqual({ done: 4, total: 9 });
        });

        test('a route pricing tells every press that is waiting on it, a late one included', async () => {
            withSale();
            const context = await buildPlannerContext();
            liquidity.progress = { done: 2, total: 5 };
            const gate = Promise.withResolvers();
            liquidity.gate = gate.promise;

            const first = [];
            const second = [];
            const one = context.routeRates('/skills/cooking', { onProgress: (p) => first.push(p) });
            await new Promise((resolve) => setTimeout(resolve, 0));
            const two = context.routeRates('/skills/cooking', {
                onProgress: (p) => second.push(p),
            });
            expect(one).toBe(two);
            gate.resolve();
            await one;

            expect(first).toEqual([{ done: 2, total: 5 }]);
            // The press that joined late is told where the sweep already is
            expect(second).toEqual([{ done: 2, total: 5 }]);
        });

        test('a callback that throws does not break the route pricing', async () => {
            withSale();
            vi.spyOn(console, 'error').mockImplementation(() => {});
            const context = await buildPlannerContext();
            liquidity.progress = { done: 1, total: 2 };
            liquidity.gate = Promise.resolve();
            const rates = await context.routeRates('/skills/cooking', {
                onProgress: () => {
                    throw new Error('gone');
                },
            });
            expect(rates.length).toBeGreaterThan(0);
            vi.restoreAllMocks();
        });
    });

    test('is measured once per pricing, and again after a new pricing', async () => {
        let calls = 0;
        rates.production = new Proxy(
            {},
            {
                get: (_target, hrid) => {
                    if (hrid !== '/actions/cooking/stew') return undefined;
                    calls += 1;
                    return { profitPerHour: 1 };
                },
            }
        );
        const context = await buildPlannerContext();
        const before = calls;
        await context.routeRates('/skills/cooking');
        await context.routeRates('/skills/cooking');
        expect(calls - before).toBe(1);
        const repriced = await buildPlannerContext();
        const afterReprice = calls;
        await repriced.routeRates('/skills/cooking');
        expect(calls - afterReprice).toBe(1);

        // Route rates bounded at another share of the traded volume are measured again
        liquidity.share = 0.5;
        try {
            await repriced.routeRates('/skills/cooking');
            expect(calls - afterReprice).toBe(2);
        } finally {
            delete liquidity.share;
        }
    });
});

describe('recursive craft eligibility prerequisites', () => {
    afterEach(() => {
        craft.plan = null;
    });
    test('includes the highest requirement of repeated intermediate crafts once per skill', async () => {
        game.skills = [{ skillHrid: '/skills/cooking', level: 5 }];
        for (const level of [20, 40, 30]) {
            game.actionDetailMap[`/actions/cooking/intermediate_${level}`] = {
                type: '/action_types/cooking',
                name: `Ingredient ${level}`,
                levelRequirement: { skillHrid: '/skills/cooking', level },
            };
        }
        craft.plan = {
            strategy: 'craft',
            totalCost: 100,
            unitCost: 100,
            actionHrid: '/actions/cooking/stew',
            children: [20, 40, 30].map((level) => ({
                strategy: 'craft',
                actionHrid: `/actions/cooking/intermediate_${level}`,
                children: [],
            })),
        };
        const context = await buildPlannerContext();
        expect(context.acquire('/items/stew').requires).toEqual([
            { skillHrid: '/skills/cooking', level: 40, teaSkillLevelBonus: 0, actionLevelBonus: 0 },
        ]);
        expect(context.acquire('/items/stew').eligibility.status).toBe('blocked');
    });
    test('does not require levels for a purchased intermediate', async () => {
        craft.plan = {
            strategy: 'craft',
            totalCost: 100,
            unitCost: 100,
            actionHrid: '/actions/cooking/stew',
            children: [{ strategy: 'buy', actionHrid: '/actions/unknown' }],
        };
        const context = await buildPlannerContext();
        expect(context.acquire('/items/stew').eligibility.status).toBe('available');
    });
});
