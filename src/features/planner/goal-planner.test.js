/**
 * What the planner decides, given what it is told.
 *
 * Every test here builds its own context, which is the point of the engine
 * taking one: the interesting behaviour is a *choice between costed options*,
 * and a choice can only be tested when the fixture can move the prices. "Buying
 * is cheaper" and "crafting is cheaper" are the same code twice.
 *
 * The enhancement figures are pulled through the real Markov calculator rather
 * than typed in, so a change to the chain shows up here as a changed plan rather
 * than as a plan that quietly disagrees with every other surface in the script.
 */

import { describe, test, expect, beforeAll } from 'vitest';
import * as mathjs from 'mathjs';
import { calculateEnhancement } from '../../utils/enhancement-calculator.js';
import { calculateMultiLevelProgress } from '../../utils/experience-calculator.js';
import {
    planGoal,
    planGoals,
    normalizeGoal,
    orderSteps,
    summarize,
    planEarnings,
    describeLeg,
    sustainableGold,
    createResourceLedger,
    reservationLines,
    reservationClaims,
    peakFunds,
    GOAL_TYPES,
} from './goal-planner.js';

beforeAll(() => {
    globalThis.math = mathjs;
});

/** A level table where each level costs 1,000 more experience than the last */
const LEVEL_TABLE = Array.from({ length: 201 }, (_, level) => level * 1000);

/**
 * A context with nothing in it, so each test only states what it cares about.
 * @param {Object} [overrides] - Fields to replace
 * @returns {Object} A planning context
 */
function context(overrides = {}) {
    return {
        now: 1_700_000_000_000,
        gold: 0,
        levelExperienceTable: LEVEL_TABLE,
        itemName: (hrid) => hrid.split('/').pop(),
        skillName: (hrid) =>
            hrid
                .split('/')
                .pop()
                .replace(/^./, (letter) => letter.toUpperCase()),
        houseRoomName: (hrid) => hrid.split('/').pop(),
        skill: () => ({ level: 1, experience: 0 }),
        owned: () => 0,
        ownedEnhancementLevel: () => -1,
        houseLevel: () => 0,
        goldRates: () => [],
        xpRates: () => [],
        acquire: () => null,
        enhance: () => null,
        houseCost: () => null,
        ...overrides,
    };
}

/**
 * @param {Object} plan - A plan
 * @param {string} id - A step id
 * @returns {Object|undefined} That step
 */
const step = (plan, id) => plan.steps.find((entry) => entry.id === id);

describe('normalizeGoal', () => {
    test('names every type it can plan', () => {
        expect(Object.keys(GOAL_TYPES).sort()).toEqual(['equipment', 'gold', 'house', 'skill']);
    });

    test('rejects a goal it cannot plan rather than half-building it', () => {
        expect(normalizeGoal({ type: 'gold', amount: 0 })).toBeNull();
        expect(normalizeGoal({ type: 'equipment' })).toBeNull();
        expect(normalizeGoal({ type: 'nonsense', amount: 5 })).toBeNull();
        expect(normalizeGoal(null)).toBeNull();
    });

    test('clamps an enhancement level to what the game allows', () => {
        expect(normalizeGoal({ type: 'equipment', itemHrid: '/items/x', enhancementLevel: 99 }).enhancementLevel).toBe(
            20
        );
    });
});

describe('a gold target', () => {
    test('picks the best of the rates it is given', () => {
        const plan = planGoal(
            { type: 'gold', amount: 500_000_000 },
            context({
                gold: 100_000_000,
                goldRates: () => [
                    { label: 'Slow', goldPerHour: 1_000_000 },
                    { label: 'Fast', goldPerHour: 4_000_000 },
                    { label: 'Middling', goldPerHour: 2_000_000 },
                ],
            })
        );

        const earn = step(plan, 'earn');
        expect(earn.details.rate.label).toBe('Fast');
        expect(earn.goldDelta).toBe(400_000_000);
        expect(earn.timeHours).toBeCloseTo(100, 6);
        expect(earn.description).toContain('Fast');
    });

    test('ranks all four sources of income against each other and takes the winner', () => {
        // One rate per provider, in the shape each of them hands over
        const fromEveryProvider = [
            { actionHrid: '/actions/milking/cow', label: 'Milk a Cow', goldPerHour: 900_000, kind: 'gathering' },
            { actionHrid: '/actions/cooking/stew', label: 'Cook Stew', goldPerHour: 1_400_000, kind: 'production' },
            {
                actionHrid: '/actions/alchemy/transmute',
                label: 'Transmute Ore',
                goldPerHour: 1_800_000,
                kind: 'alchemy',
            },
            {
                actionHrid: '/actions/combat/fly',
                label: 'Fly Zone T2 — from your all-zones run 3d ago',
                goldPerHour: 2_100_000,
                kind: 'combat',
            },
        ];

        const plan = planGoal(
            { type: 'gold', amount: 21_000_000 },
            context({ gold: 0, goldRates: () => fromEveryProvider })
        );

        const earn = step(plan, 'earn');
        expect(earn.details.rate.kind).toBe('combat');
        expect(earn.timeHours).toBeCloseTo(10, 6);
        // And the losers stay on the card as alternatives, best first
        expect(earn.details.alternatives.map((rate) => rate.kind)).toEqual([
            'combat',
            'alchemy',
            'production',
            'gathering',
        ]);
    });

    test('picks alchemy when alchemy is what wins', () => {
        const plan = planGoal(
            { type: 'gold', amount: 12_000_000 },
            context({
                gold: 0,
                goldRates: () => [
                    { label: 'Milk a Cow', goldPerHour: 900_000, kind: 'gathering' },
                    { label: 'Transmute Ore', goldPerHour: 3_000_000, kind: 'alchemy' },
                ],
            })
        );

        const earn = step(plan, 'earn');
        expect(earn.description).toContain('Transmute Ore');
        expect(earn.timeHours).toBeCloseTo(4, 6);
    });

    test('ignores a provider that offered nothing, rather than quoting a zero rate', () => {
        // What a character with no all-zones run and no profitable alchemy sees
        const plan = planGoal(
            { type: 'gold', amount: 2_000_000 },
            context({
                gold: 0,
                goldRates: () => [
                    { label: 'Milk a Cow', goldPerHour: 500_000, kind: 'gathering' },
                    { label: 'Transmute Ore', goldPerHour: 0, kind: 'alchemy' },
                ],
            })
        );

        const earn = step(plan, 'earn');
        expect(earn.details.rate.kind).toBe('gathering');
        expect(earn.details.alternatives).toHaveLength(1);
        expect(earn.timeHours).toBeCloseTo(4, 6);
    });

    test('a target already met comes back done, with nothing left to do', () => {
        const plan = planGoal({ type: 'gold', amount: 100 }, context({ gold: 250 }));

        expect(plan.satisfied).toBe(true);
        expect(step(plan, 'earn').done).toBe(true);
        expect(plan.totals.timeHours).toBe(0);
        expect(plan.totals.stepsDone).toBe(1);
    });

    test('says so when there is no rate to measure against', () => {
        const plan = planGoal({ type: 'gold', amount: 100 }, context({ gold: 0 }));

        expect(step(plan, 'earn').timeHours).toBeNull();
        expect(plan.warnings.join(' ')).toContain('No earning rate');
    });
});

describe('a rate is only a rate while its inputs last', () => {
    /** The bug in one object: one crossbow, decomposed, at a fantasy hourly rate */
    const crossbow = {
        label: 'Decompose Sundering Crossbow ★',
        kind: 'alchemy',
        goldPerHour: 437_900_000_000,
        sustainable: {
            gold: 851_200_000,
            goldPerUnit: 851_200_000,
            units: 1,
            unitLabel: 'Sundering Crossbow ★',
            verb: 'Decompose',
            source: 'inventory',
        },
    };
    const milking = { label: 'Milk a Cow', kind: 'gathering', goldPerHour: 12_400_000 };

    test('a rate with no ceiling is unbounded, which is the default', () => {
        expect(sustainableGold(milking)).toBe(Infinity);
        expect(sustainableGold({ sustainable: { unbounded: true } })).toBe(Infinity);
        expect(sustainableGold(crossbow)).toBe(851_200_000);
    });

    test('an absent ceiling is unbounded, not zero — Number(null) must not zero the rate', () => {
        // A cap that says nothing about gold limits nothing. Coercing null to 0
        // silently removed the rate from the ranking altogether.
        expect(sustainableGold({ sustainable: { gold: null, unitLabel: 'Ore' } })).toBe(Infinity);
        expect(sustainableGold({ sustainable: { unitLabel: 'Ore' } })).toBe(Infinity);
        // A measured empty stack is a real zero and stays one
        expect(sustainableGold({ sustainable: { gold: 0 } })).toBe(0);
    });

    test('the windfall is taken once, and the rest is earned honestly', () => {
        const { legs, hours, covered } = planEarnings([milking, crossbow], 903_400_000);

        expect(legs).toHaveLength(2);
        expect(legs[0].rate.label).toBe('Decompose Sundering Crossbow ★');
        expect(legs[0].gold).toBe(851_200_000);
        expect(legs[0].units).toBe(1);
        expect(legs[0].oneOff).toBe(true);

        expect(legs[1].rate.label).toBe('Milk a Cow');
        expect(legs[1].gold).toBe(903_400_000 - 851_200_000);
        expect(legs[1].oneOff).toBe(false);

        // Seven seconds of crossbow plus four hours of cow, not seven seconds
        expect(hours).toBeCloseTo(851_200_000 / 437_900_000_000 + 52_200_000 / 12_400_000, 6);
        expect(covered).toBe(true);
    });

    test('the step says what you actually do, not a per-hour figure nobody can earn', () => {
        const plan = planGoal(
            { type: 'gold', amount: 903_400_000 },
            context({ gold: 0, goldRates: () => [milking, crossbow] })
        );

        const earn = step(plan, 'earn');
        expect(earn.description).toContain('Decompose 1 Sundering Crossbow ★ (+851.2M one-off)');
        expect(earn.description).toContain('Milk a Cow at 12.4M/hr');
        // The number that started all this is nowhere on the step
        expect(earn.description).not.toContain('437.9B');
    });

    test('a windfall that covers the whole target on its own is still a windfall', () => {
        // The screenshot bug. One charm stack worth more than the goal needs, so
        // the leg never exhausts it and there is no fallback leg behind it — and
        // the step read "Master Tailoring Charm at 134.3B/hr" beside "24s".
        const charms = {
            label: 'Decompose Master Tailoring Charm',
            kind: 'alchemy',
            goldPerHour: 134_300_000_000,
            sustainable: {
                gold: 1_200_000_000,
                goldPerUnit: 40_000_000,
                units: 30,
                unitLabel: 'Master Tailoring Charm',
                verb: 'Decompose',
            },
        };

        const { legs } = planEarnings([charms], 877_900_000);

        expect(legs).toHaveLength(1);
        expect(legs[0].exhausts).toBe(false);
        expect(legs[0].oneOff).toBe(true);
        expect(describeLeg(legs[0])).toBe('Decompose 22 Master Tailoring Charm (+877.9M one-off)');
    });

    test('and says so on the step, whichever kind of goal asked for it', () => {
        const charms = {
            label: 'Decompose Master Tailoring Charm',
            kind: 'alchemy',
            goldPerHour: 134_300_000_000,
            sustainable: {
                gold: 1_200_000_000,
                goldPerUnit: 40_000_000,
                units: 30,
                unitLabel: 'Master Tailoring Charm',
                verb: 'Decompose',
            },
        };

        const gold = planGoal({ type: 'gold', amount: 500_000_000 }, context({ gold: 0, goldRates: () => [charms] }));
        expect(step(gold, 'earn').description).toContain('one-off');
        expect(step(gold, 'earn').description).not.toContain('/hr');

        const funded = planGoal(
            { type: 'equipment', itemHrid: '/items/cape', enhancementLevel: 0 },
            context({
                gold: 0,
                goldRates: () => [charms],
                acquire: () => ({ strategy: 'buy', totalCost: 877_900_000, buyPrice: 877_900_000, requires: [] }),
            })
        );
        expect(step(funded, 'fund').description).toContain('(+877.9M one-off)');
        expect(step(funded, 'fund').description).not.toContain('/hr');
    });

    test('a ceiling that outlasts an hour is still an income, and is quoted as one', () => {
        const ore = {
            label: 'Transmute Ore',
            goldPerHour: 30_000_000,
            sustainable: { gold: 90_000_000, goldPerUnit: 3_000, units: 30_000, unitLabel: 'Ore', verb: 'Transmute' },
        };
        const { legs } = planEarnings([ore, milking], 120_000_000);

        expect(legs[0].oneOff).toBe(false);
        expect(legs[0].hours).toBeCloseTo(3, 6);
        expect(describeLeg(legs[0])).toBe('Transmute Ore at 30.0M/hr, for 90.0M');
        expect(legs[1].rate.label).toBe('Milk a Cow');
    });

    test('an uncapped method covers the remainder in one leg, whatever is below it', () => {
        const { legs } = planEarnings([crossbow, milking, { label: 'Slow', goldPerHour: 1 }], 5_000_000_000);
        expect(legs.map((leg) => leg.rate.label)).toEqual(['Decompose Sundering Crossbow ★', 'Milk a Cow']);
    });

    test('a stack that has run out is not offered at all', () => {
        const empty = { ...crossbow, sustainable: { ...crossbow.sustainable, gold: 0, units: 0 } };
        const plan = planGoal(
            { type: 'gold', amount: 10_000_000 },
            context({ gold: 0, goldRates: () => [empty, milking] })
        );

        const earn = step(plan, 'earn');
        expect(earn.details.rate.label).toBe('Milk a Cow');
        expect(earn.details.alternatives.map((rate) => rate.label)).toEqual(['Milk a Cow']);
    });

    test('when nothing can cover the target the plan says so rather than inventing time', () => {
        const { covered, gold, hours } = planEarnings([crossbow], 2_000_000_000);
        expect(covered).toBe(false);
        expect(gold).toBe(851_200_000);
        expect(hours).toBeNull();

        const plan = planGoal(
            { type: 'gold', amount: 2_000_000_000 },
            context({ gold: 0, goldRates: () => [crossbow] })
        );
        expect(step(plan, 'earn').timeHours).toBeNull();
        expect(plan.warnings.join(' ')).toContain('run out of what they consume');
    });

    test('the same ceiling applies to the funding a purchase needs', () => {
        const plan = planGoal(
            { type: 'equipment', itemHrid: '/items/cape', enhancementLevel: 0 },
            context({
                gold: 0,
                goldRates: () => [milking, crossbow],
                acquire: () => ({ strategy: 'buy', totalCost: 900_000_000, buyPrice: 900_000_000, requires: [] }),
            })
        );

        const fund = step(plan, 'fund');
        expect(fund.details.legs.map((leg) => leg.oneOff)).toEqual([true, false]);
        expect(fund.description).toContain('one-off');
    });
});

describe('one bagful, shared between the goals', () => {
    /**
     * A context whose bag holds the one crossbow the alchemy rate below decomposes, as the live one does
     * @param {Object} [overrides] - Fields to replace
     * @returns {Object} A planning context
     */
    const bagContext = (overrides = {}) =>
        context({ owned: (hrid) => (hrid === '/items/sundering_crossbow' ? 1 : 0), ...overrides });
    /** The bug in one object: one crossbow, decomposed, at a fantasy hourly rate */
    const crossbow = () => ({
        label: 'Decompose Sundering Crossbow ★',
        kind: 'alchemy',
        actionHrid: '/actions/alchemy/decompose',
        itemHrid: '/items/sundering_crossbow',
        goldPerHour: 437_900_000_000,
        sustainable: {
            gold: 800_000_000,
            goldPerUnit: 800_000_000,
            units: 1,
            unitLabel: 'Sundering Crossbow ★',
            verb: 'Decompose',
            source: 'inventory',
        },
    });
    const milking = { label: 'Milk a Cow', kind: 'gathering', goldPerHour: 10_000_000 };

    /**
     * @param {Object} plan - A plan
     * @returns {Object|undefined} Whichever step does this plan's earning
     */
    const earning = (plan) => plan.steps.find((entry) => entry.kind === 'earn');

    test('the first goal takes the crossbow and the second plans without it', () => {
        const plans = planGoals(
            [
                { id: 'a', type: 'gold', amount: 800_000_000 },
                { id: 'b', type: 'gold', amount: 800_000_000 },
            ],
            bagContext({ gold: 0, goldRates: () => [milking, crossbow()] })
        );

        expect(earning(plans[0]).details.legs[0].rate.label).toContain('Sundering Crossbow');
        // Second goal: the stack is gone, so it falls through to the next-best
        // method exactly as it would if the bag had been empty to begin with
        expect(earning(plans[1]).details.legs.map((leg) => leg.rate.label)).toEqual(['Milk a Cow']);
        expect(earning(plans[1]).timeHours).toBeCloseTo(80, 6);
    });

    test('and says who took it, rather than quietly showing a worse rate', () => {
        const plans = planGoals(
            [
                { id: 'a', type: 'skill', skillHrid: '/skills/cheesesmithing', targetLevel: 108 },
                { id: 'b', type: 'gold', amount: 800_000_000 },
            ],
            bagContext({
                gold: 0,
                skill: () => ({ level: 100, experience: 100_000 }),
                xpRates: () => [
                    {
                        label: 'Cheese',
                        requiredLevel: 1,
                        xpPerHour: 1000,
                        xpPerAction: 100,
                        actionTime: 10,
                        totalEfficiency: 0,
                        // Dear enough that funding the grind eats the whole crossbow
                        goldPerHour: -8_000_000_000,
                    },
                ],
                goldRates: () => [milking, crossbow()],
            })
        );

        expect(plans[0].title).toBe('Cheesesmithing 108');
        const notes = earning(plans[1]).details.ledgerNotes;
        expect(notes).toContain("Sundering Crossbow ★ already spent by 'Cheesesmithing 108'");
    });

    test('a stack only partly spent leaves the rest, and says how much', () => {
        const plans = planGoals(
            [
                { id: 'a', type: 'gold', amount: 300_000_000 },
                { id: 'b', type: 'gold', amount: 800_000_000 },
            ],
            bagContext({ gold: 0, goldRates: () => [milking, crossbow()] })
        );

        const legs = earning(plans[1]).details.legs;
        expect(legs[0].rate.label).toContain('Sundering Crossbow');
        expect(legs[0].gold).toBe(500_000_000);
        expect(earning(plans[1]).details.ledgerNotes.join(' ')).toContain('partly spent');
    });

    test('coins in hand are spent once, so the second goal has to earn them', () => {
        const acquire = () => ({ strategy: 'buy', totalCost: 40_000_000, buyPrice: 40_000_000, requires: [] });
        const plans = planGoals(
            [
                { id: 'a', type: 'equipment', itemHrid: '/items/cape', enhancementLevel: 0 },
                { id: 'b', type: 'equipment', itemHrid: '/items/boots', enhancementLevel: 0 },
            ],
            bagContext({ gold: 50_000_000, acquire, goldRates: () => [milking] })
        );

        // 50M covers the first cape outright
        expect(plans[0].steps.map((entry) => entry.id)).not.toContain('fund');
        // 10M left, so the second is 30M short rather than fully funded
        const fund = plans[1].steps.find((entry) => entry.id === 'fund');
        expect(fund.goldDelta).toBe(30_000_000);
        expect(fund.details.ledgerNotes.join(' ')).toContain('already committed');
    });

    test('a gold goal holds its coins rather than lending them to the goal below', () => {
        const plans = planGoals(
            [
                { id: 'a', type: 'gold', amount: 500_000_000 },
                { id: 'b', type: 'equipment', itemHrid: '/items/cape', enhancementLevel: 0 },
            ],
            bagContext({
                gold: 50_000_000,
                acquire: () => ({ strategy: 'buy', totalCost: 40_000_000, buyPrice: 40_000_000, requires: [] }),
                goldRates: () => [milking],
            })
        );

        // You cannot both keep 500M and spend 40M of it on a cape
        expect(plans[1].steps.find((entry) => entry.id === 'fund').goldDelta).toBe(40_000_000);
    });

    test('an unbounded method is never claimed, because nothing runs out', () => {
        const plans = planGoals(
            [
                { id: 'a', type: 'gold', amount: 100_000_000 },
                { id: 'b', type: 'gold', amount: 100_000_000 },
            ],
            bagContext({ gold: 0, goldRates: () => [milking] })
        );

        expect(earning(plans[0]).timeHours).toBeCloseTo(10, 6);
        expect(earning(plans[1]).timeHours).toBeCloseTo(10, 6);
        expect(earning(plans[1]).details.ledgerNotes).toEqual([]);
    });

    test('a satisfied goal claims nothing it does not need', () => {
        const plans = planGoals(
            [
                { id: 'a', type: 'gold', amount: 1000 },
                { id: 'b', type: 'gold', amount: 800_000_000 },
            ],
            bagContext({ gold: 1_000_000, goldRates: () => [milking, crossbow()] })
        );

        expect(plans[0].satisfied).toBe(true);
        // The satisfied goal did no earning, so the crossbow is still there
        expect(earning(plans[1]).details.legs[0].rate.label).toContain('Sundering Crossbow');
    });

    test('planning one goal on its own is unchanged — the ledger is a property of the list', () => {
        const alone = planGoal(
            { type: 'gold', amount: 800_000_000 },
            bagContext({ gold: 0, goldRates: () => [crossbow()] })
        );
        expect(step(alone, 'earn').details.legs[0].gold).toBe(800_000_000);
    });

    test('the rate list is decorated once per goal, not once per provider call', () => {
        // The ledger costs one pass over the rates per goal. If it were per call
        // it would scale with however many places happen to ask, which is the
        // kind of cost that grows silently as the planners gain steps.
        let calls = 0;
        const rates = [milking, crossbow()];
        planGoals(
            [
                { id: 'a', type: 'equipment', itemHrid: '/items/cape', enhancementLevel: 0 },
                { id: 'b', type: 'equipment', itemHrid: '/items/boots', enhancementLevel: 0 },
            ],
            bagContext({
                gold: 0,
                acquire: () => ({ strategy: 'buy', totalCost: 1_000_000_000, buyPrice: 1_000_000_000, requires: [] }),
                goldRates: () => {
                    calls += 1;
                    return rates;
                },
            })
        );

        expect(calls).toBe(2);
    });

    test('one goal does not decompose a crossbow and then coinify the same crossbow', () => {
        const coinify = {
            ...crossbow(),
            label: 'Coinify Sundering Crossbow ★',
            actionHrid: '/actions/alchemy/coinify',
            goldPerHour: 50_000_000_000,
            sustainable: { ...crossbow().sustainable, gold: 100_000_000, goldPerUnit: 100_000_000, verb: 'Coinify' },
        };
        const plan = planGoal(
            { type: 'gold', amount: 1_000_000_000 },
            bagContext({ gold: 0, goldRates: () => [milking, coinify, crossbow()] })
        );

        const legs = step(plan, 'earn').details.legs;
        expect(legs.map((leg) => leg.rate.label)).toEqual(['Decompose Sundering Crossbow ★', 'Milk a Cow']);
        expect(legs[1].gold).toBe(200_000_000);
    });

    describe('a held copy is either kept or sold, never both', () => {
        const LOG = '/items/log';
        /** Transmuting held logs: 1,000 coins a log, 500 logs in the bag */
        const transmuteLogs = () => ({
            label: 'Transmute Log',
            kind: 'alchemy',
            actionHrid: '/actions/alchemy/transmute',
            itemHrid: LOG,
            goldPerHour: 50_000_000,
            sustainable: {
                gold: 500_000,
                goldPerUnit: 1000,
                units: 500,
                unitLabel: 'Log',
                verb: 'Transmute',
                source: 'inventory',
            },
        });
        const logRoom = {
            coins: 2_000_000,
            totalValue: 3_000_000,
            materials: [{ itemHrid: LOG, count: 400, marketPrice: 2500, totalValue: 1_000_000 }],
        };
        const fund = (plan) => plan.steps.find((entry) => entry.id === 'fund' || entry.id === 'earn');
        const eatenLogs = (plan) =>
            (fund(plan)?.details.legs || [])
                .filter((leg) => leg.rate.itemHrid === LOG)
                .reduce((sum, leg) => sum + leg.gold / 1000, 0);

        test('a house goal does not transmute the logs it counts as held', () => {
            const plan = planGoal(
                { id: 'h', type: 'house', roomHrid: '/house_rooms/workshop', targetLevel: 2 },
                context({
                    gold: 0,
                    houseLevel: () => 1,
                    owned: (hrid) => (hrid === LOG ? 500 : 0),
                    houseCost: () => logRoom,
                    goldRates: () => [milking, transmuteLogs()],
                })
            );

            expect(step(plan, 'materials').done).toBe(true);
            // 400 of the 500 are the upgrade's: only 100 may be sold
            expect(eatenLogs(plan)).toBeCloseTo(100, 6);
        });

        test('a goal below does not sell what the goal above holds', () => {
            const plans = planGoals(
                [
                    { id: 'h', type: 'house', roomHrid: '/house_rooms/workshop', targetLevel: 2 },
                    { id: 'g', type: 'gold', amount: 10_000_000 },
                ],
                context({
                    gold: 3_000_000,
                    houseLevel: () => 1,
                    owned: (hrid) => (hrid === LOG ? 500 : 0),
                    houseCost: () => logRoom,
                    goldRates: () => [milking, transmuteLogs()],
                })
            );

            expect(step(plans[0], 'materials').done).toBe(true);
            expect(eatenLogs(plans[1])).toBeCloseTo(100, 6);
        });

        test('logs a goal above sells are not held for the goal below', () => {
            const plans = planGoals(
                [
                    { id: 'g', type: 'gold', amount: 300_000 },
                    { id: 'h', type: 'house', roomHrid: '/house_rooms/workshop', targetLevel: 2 },
                ],
                context({
                    gold: 0,
                    houseLevel: () => 1,
                    owned: (hrid) => (hrid === LOG ? 500 : 0),
                    houseCost: () => logRoom,
                    goldRates: () => [milking, transmuteLogs()],
                })
            );

            expect(eatenLogs(plans[0])).toBeCloseTo(300, 6);
            // 200 left, 400 needed
            expect(step(plans[1], 'materials').details.materials[0].missing).toBeCloseTo(200, 6);
        });

        test('a goal below does not decompose the +0 copy the equipment goal above enhances', () => {
            const CAPE = '/items/cape';
            const plans = planGoals(
                [
                    { id: 'e', type: 'equipment', itemHrid: CAPE, enhancementLevel: 5 },
                    { id: 'g', type: 'gold', amount: 10_000_000 },
                ],
                context({
                    gold: 10_000_000,
                    ownedEnhancementLevel: () => 0,
                    owned: (hrid) => (hrid === CAPE ? 1 : 0),
                    enhance: () => ({
                        attempts: 10,
                        totalCost: 1_000_000,
                        totalTimeSeconds: 600,
                        baseCost: 0,
                        materialBill: [{ itemHrid: '/items/x', count: 10, unitPrice: 100_000 }],
                    }),
                    goldRates: () => [
                        milking,
                        {
                            label: 'Decompose Cape',
                            kind: 'alchemy',
                            itemHrid: CAPE,
                            goldPerHour: 900_000_000,
                            sustainable: { gold: 4_000_000, goldPerUnit: 4_000_000, units: 1, source: 'inventory' },
                        },
                    ],
                })
            );

            expect(step(plans[1], 'earn').details.legs.map((leg) => leg.rate.label)).toEqual(['Milk a Cow']);
        });

        describe('a worn +0 copy is the base before a bag copy', () => {
            const CAPE = '/items/cape';
            /**
             * Equipment goals on the cape, then a gold goal that could decompose capes from the bag
             * @param {Array<number>} targets - Enhancement targets of the cape goals, in order
             * @param {{worn: number, bag: number}} copies - +0 capes worn and in the bag
             * @returns {Array<string>} The gold goal's earning legs, as `label xUnits`
             */
            const goldLegs = (targets, { worn, bag }) => {
                const plans = planGoals(
                    [
                        ...targets.map((level, index) => ({
                            id: `e${index}`,
                            type: 'equipment',
                            itemHrid: CAPE,
                            enhancementLevel: level,
                        })),
                        { id: 'g', type: 'gold', amount: 100_000_000 },
                    ],
                    context({
                        // Enough for the cape goals' runs, not for the gold goal
                        gold: 3_000_000,
                        ownedEnhancementLevel: () => 0,
                        wornCount: (hrid, level) => (hrid === CAPE && level === 0 ? worn : 0),
                        owned: (hrid) => (hrid === CAPE ? bag : 0),
                        enhance: () => ({
                            attempts: 10,
                            totalCost: 1_000_000,
                            totalTimeSeconds: 600,
                            baseCost: 0,
                            materialBill: [{ itemHrid: '/items/x', count: 10, unitPrice: 100_000 }],
                        }),
                        goldRates: () => [
                            milking,
                            {
                                label: 'Decompose Cape',
                                kind: 'alchemy',
                                itemHrid: CAPE,
                                goldPerHour: 900_000_000,
                                sustainable: {
                                    gold: bag * 4_000_000,
                                    goldPerUnit: 4_000_000,
                                    units: bag,
                                    source: 'inventory',
                                },
                            },
                        ],
                    })
                );
                const earn = plans[plans.length - 1].steps.find((entry) => entry.id === 'earn');
                return earn.details.legs.map((leg) => `${leg.rate.label} x${Math.round(leg.units ?? 0)}`);
            };

            test('the goal enhances the worn cape, so the bag spare stays free to the goal below', () => {
                expect(goldLegs([5], { worn: 1, bag: 1 })[0]).toBe('Decompose Cape x1');
            });

            test('with no worn cape the bag copy is still the base, and kept', () => {
                expect(goldLegs([5], { worn: 0, bag: 1 })).toEqual(['Milk a Cow x0']);
            });

            test('a goal already met by the worn cape keeps nothing from the bag', () => {
                expect(goldLegs([0], { worn: 1, bag: 1 })[0]).toBe('Decompose Cape x1');
            });

            test('two goals on the cape are one cape, which reaches both', () => {
                // The worn cape is enhanced to +7 past +5, so every bag cape is free
                expect(goldLegs([5, 7], { worn: 1, bag: 2 })[0]).toBe('Decompose Cape x2');
                expect(goldLegs([5, 7], { worn: 0, bag: 2 })[0]).toBe('Decompose Cape x1');
                expect(goldLegs([7, 5], { worn: 0, bag: 1 })).toEqual(['Milk a Cow x0']);
            });
        });

        test('two methods on one stack share it, though the market cut each below the stack', () => {
            // 500 logs; the book lets decompose realize 50 of them and transmute 30
            const decompose = {
                ...transmuteLogs(),
                label: 'Decompose Log',
                actionHrid: '/actions/alchemy/decompose',
                goldPerHour: 60_000_000,
                sustainable: { ...transmuteLogs().sustainable, gold: 50_000, units: 50, verb: 'Decompose' },
            };
            const transmute = {
                ...transmuteLogs(),
                sustainable: { ...transmuteLogs().sustainable, gold: 30_000, units: 30 },
            };
            const plan = planGoal(
                { id: 'g', type: 'gold', amount: 10_000_000 },
                context({
                    gold: 0,
                    owned: (hrid) => (hrid === LOG ? 500 : 0),
                    goldRates: () => [milking, decompose, transmute],
                })
            );

            expect(step(plan, 'earn').details.legs.map((leg) => [leg.rate.label, leg.gold])).toEqual([
                ['Decompose Log', 50_000],
                ['Transmute Log', 30_000],
                ['Milk a Cow', 9_920_000],
            ]);
        });

        test('an equipment goal does not decompose the +0 copy it is about to enhance', () => {
            const CAPE = '/items/cape';
            const plan = planGoal(
                { id: 'e', type: 'equipment', itemHrid: CAPE, enhancementLevel: 5 },
                context({
                    gold: 0,
                    ownedEnhancementLevel: () => 0,
                    owned: (hrid) => (hrid === CAPE ? 1 : 0),
                    enhance: () => ({
                        attempts: 10,
                        totalCost: 5_000_000,
                        totalTimeSeconds: 600,
                        baseCost: 0,
                        materialBill: [{ itemHrid: '/items/x', count: 10, unitPrice: 500_000 }],
                    }),
                    goldRates: () => [
                        milking,
                        {
                            label: 'Decompose Cape',
                            kind: 'alchemy',
                            itemHrid: CAPE,
                            goldPerHour: 900_000_000,
                            sustainable: { gold: 4_000_000, goldPerUnit: 4_000_000, units: 1, source: 'inventory' },
                        },
                    ],
                })
            );

            const legs = step(plan, 'fund').details.legs;
            expect(legs.map((leg) => leg.rate.label)).toEqual(['Milk a Cow']);
        });
    });
});

describe('an unpriced goal casts a bound on the goals below it', () => {
    const milking = { label: 'Milk a Cow', kind: 'gathering', goldPerHour: 10_000_000 };

    test('a goal with an unpriced step marks a later goal as a bound, naming it', () => {
        const plans = planGoals(
            [
                { id: 'a', type: 'equipment', itemHrid: '/items/cape', enhancementLevel: 0 },
                { id: 'b', type: 'gold', amount: 100_000_000 },
            ],
            context({ gold: 0, acquire: () => null, goldRates: () => [milking] })
        );

        expect(plans[0].totals.costKnown).toBe(false);
        // The unpriced goal is the first of its kind, so nothing reaches back onto it
        expect(plans[0].totals.fundingBound).toBe(false);

        // b priced cleanly on its own, but its free coins lean on a over-generous
        // "have" the ledger could not fully reserve out of
        expect(plans[1].totals.costKnown).not.toBe(false);
        expect(plans[1].totals.fundingBound).toBe(true);
        expect(plans[1].totals.fundingBoundBecause).toEqual(['Own cape']);
        expect(plans[1].warnings.join(' ')).toContain("'Own cape'");
    });

    test('once the earlier goal prices cleanly, the next goal is exact again', () => {
        const plans = planGoals(
            [
                { id: 'a', type: 'equipment', itemHrid: '/items/cape', enhancementLevel: 0 },
                { id: 'b', type: 'gold', amount: 100_000_000 },
            ],
            context({
                gold: 0,
                acquire: () => ({ strategy: 'buy', totalCost: 1000, buyPrice: 1000, requires: [] }),
                goldRates: () => [milking],
            })
        );

        expect(plans[0].totals.costKnown).toBe(true);
        expect(plans[1].totals.fundingBound).toBe(false);
        expect(plans[1].totals.fundingBoundBecause).toEqual([]);
    });

    test('a house goal counted partly at vendor price marks the next goal as a bound', () => {
        const goo = { itemHrid: '/items/goo', name: 'Goo', count: 10, marketPrice: 5, totalValue: 50 };
        const plansWith = (vendorPriced) =>
            planGoals(
                [
                    { id: 'h', type: 'house', roomHrid: '/house_rooms/workshop', targetLevel: 2 },
                    { id: 'b', type: 'gold', amount: 50 },
                ],
                context({
                    gold: 100,
                    houseLevel: () => 1,
                    houseCost: () => ({ coins: 0, totalValue: 50, materials: [{ ...goo, vendorPriced }] }),
                    goldRates: () => [milking],
                })
            );

        const [house, next] = plansWith(true);
        expect(house.totals.costFloor).toBe(true);
        expect(next.totals.fundingBound).toBe(true);
        expect(next.totals.fundingBoundBecause).toEqual([house.title]);

        expect(plansWith(false)[1].totals.fundingBound).toBe(false);
    });

    test('an unpriced goal never reaches back onto a goal planned before it', () => {
        const plans = planGoals(
            [
                { id: 'b', type: 'gold', amount: 100_000_000 },
                { id: 'a', type: 'equipment', itemHrid: '/items/cape', enhancementLevel: 0 },
            ],
            context({ gold: 0, acquire: () => null, goldRates: () => [milking] })
        );

        expect(plans[0].totals.fundingBound).toBe(false);
        expect(plans[1].totals.costKnown).toBe(false);
    });
});

describe('a method you cannot start is not a recommendation', () => {
    const transmute = {
        label: 'Transmute Ore',
        kind: 'alchemy',
        actionHrid: '/actions/alchemy/transmute',
        goldPerHour: 80_000_000,
        // What one action costs to begin: the catalyst and the drinks
        upfrontCost: 12_000_000,
    };
    const milking = { label: 'Milk a Cow', kind: 'gathering', goldPerHour: 10_000_000, upfrontCost: 0 };

    test('a rate that costs more to start than you hold is not offered', () => {
        const plan = planGoal(
            { type: 'gold', amount: 500_000_000 },
            context({ gold: 3_000_000, goldRates: () => [transmute, milking] })
        );

        // planGoal on its own has no ledger, so the filter has to live somewhere
        // both paths reach — it does, in the ledger's view, which planGoals uses
        expect(step(plan, 'earn').details.rate.label).toBe('Transmute Ore');
    });

    test('planned as a list, it is excluded and says what it needed', () => {
        const [plan] = planGoals(
            [{ id: 'g', type: 'gold', amount: 500_000_000 }],
            context({ gold: 3_000_000, goldRates: () => [transmute, milking] })
        );

        const earn = step(plan, 'earn');
        expect(earn.details.rate.label).toBe('Milk a Cow');
        expect(earn.details.alternatives.map((rate) => rate.label)).toEqual(['Milk a Cow']);
        expect(earn.details.ledgerNotes).toContain('Transmute Ore needs ~12.0M upfront to start — you have 3.0M');
    });

    test('and comes back the moment the coins are there', () => {
        const [plan] = planGoals(
            [{ id: 'g', type: 'gold', amount: 500_000_000 }],
            context({ gold: 12_000_000, goldRates: () => [transmute, milking] })
        );

        expect(step(plan, 'earn').details.rate.label).toBe('Transmute Ore');
        expect(step(plan, 'earn').details.ledgerNotes).toEqual([]);
    });

    test('a goal above can spend the coins out from under it', () => {
        const plans = planGoals(
            [
                { id: 'a', type: 'equipment', itemHrid: '/items/cape', enhancementLevel: 0 },
                { id: 'b', type: 'gold', amount: 500_000_000 },
            ],
            context({
                gold: 12_000_000,
                acquire: () => ({ strategy: 'buy', totalCost: 11_000_000, buyPrice: 11_000_000, requires: [] }),
                goldRates: () => [transmute, milking],
            })
        );

        // The cape eats 11M of the 12M, so the second goal can no longer start
        // the method the first goal could — the same ledger, a different cap
        const earn = step(plans[1], 'earn');
        expect(earn.details.rate.label).toBe('Milk a Cow');
        expect(earn.details.ledgerNotes.join(' ')).toContain('needs ~12.0M upfront to start — you have 1.0M');
    });

    test('a method that needs nothing upfront is never blocked', () => {
        const [plan] = planGoals(
            [{ id: 'g', type: 'gold', amount: 500_000_000 }],
            context({ gold: 0, goldRates: () => [milking] })
        );

        expect(step(plan, 'earn').details.rate.label).toBe('Milk a Cow');
        expect(step(plan, 'earn').details.ledgerNotes).toEqual([]);
    });

    test('a rate that says nothing about capital is taken at its word', () => {
        // Combat rates come from a saved simulation and carry no input cost
        const [plan] = planGoals(
            [{ id: 'g', type: 'gold', amount: 500_000_000 }],
            context({ gold: 0, goldRates: () => [{ label: 'Fly Zone T2', kind: 'combat', goldPerHour: 20_000_000 }] })
        );

        expect(step(plan, 'earn').details.rate.label).toBe('Fly Zone T2');
    });
});

describe('a bound the rate was already reduced by is said beside it', () => {
    test('a throttled leg names the market volume that throttled it', () => {
        const charm = {
            label: 'Decompose Master Tailoring Charm',
            kind: 'alchemy',
            goldPerHour: 1_200_000,
            limits: [{ kind: 'volume', note: 'limited by market volume (~1/week)' }],
            sustainable: {
                gold: 200_000_000,
                goldPerUnit: 40_000_000,
                units: 5,
                unitLabel: 'Master Tailoring Charm',
                verb: 'Decompose',
            },
        };

        const plan = planGoal({ type: 'gold', amount: 100_000_000 }, context({ gold: 0, goldRates: () => [charm] }));

        // A reader who knows this method is worth billions will assume the
        // planner is broken unless it says what it took off
        expect(step(plan, 'earn').description).toContain('limited by market volume (~1/week)');
    });
});

describe('createResourceLedger', () => {
    const stack = {
        label: 'Transmute Ore',
        kind: 'alchemy',
        itemHrid: '/items/ore',
        goldPerHour: 30_000_000,
        sustainable: { gold: 90_000_000, goldPerUnit: 3000, units: 30_000, unitLabel: 'Ore', verb: 'Transmute' },
    };

    test('an untouched ledger hands the context straight through', () => {
        const ledger = createResourceLedger(1000);
        const view = ledger.view(context({ gold: 1000, goldRates: () => [stack] }));

        expect(view.gold).toBe(1000);
        expect(view.goldRates()[0]).toBe(stack);
        expect(view.rateClaims()).toEqual([]);
    });

    test('a recorded leg comes off the ceiling and off the unit count with it', () => {
        const ledger = createResourceLedger(0);
        ledger.record({
            title: 'Some goal',
            type: 'gold',
            goal: { amount: 0 },
            totals: { goldSpend: 0 },
            steps: [{ done: false, details: { legs: [{ rate: stack, gold: 60_000_000 }] } }],
        });

        const decorated = ledger.view(context({ goldRates: () => [stack] })).goldRates()[0];
        expect(decorated.sustainable.gold).toBe(30_000_000);
        expect(decorated.sustainable.units).toBe(10_000);
        // The original is untouched, or the next refresh would start from a lie
        expect(stack.sustainable.gold).toBe(90_000_000);
    });

    test('a gear goal that trains first claims its earning once, not once per training step', () => {
        const ledger = createResourceLedger(0);
        const train = (skillHrid) => ({
            kind: 'train',
            done: false,
            goldDelta: 0,
            details: { skillHrid, targetLevel: 50 },
        });
        ledger.record({
            title: 'Gear',
            type: 'equipment',
            goal: { type: 'equipment', itemHrid: '/items/cape', enhancementLevel: 0 },
            totals: { goldSpend: 0 },
            steps: [
                train('/skills/attack'),
                train('/skills/defense'),
                { kind: 'earn', done: false, details: { legs: [{ rate: stack, gold: 30_000_000 }] } },
            ],
        });

        const view = ledger.view(context({ goldRates: () => [stack] }));
        expect(view.rateClaims()).toMatchObject([{ claimed: 30_000_000, remaining: 60_000_000 }]);
    });

    test('a step already done consumed nothing, so it claims nothing', () => {
        const ledger = createResourceLedger(0);
        ledger.record({
            title: 'Some goal',
            type: 'gold',
            goal: { amount: 0 },
            totals: { goldSpend: 0 },
            steps: [{ done: true, details: { legs: [{ rate: stack, gold: 60_000_000 }] } }],
        });

        expect(ledger.view(context({ goldRates: () => [stack] })).rateClaims()).toEqual([]);
    });

    test('coins are claimed up to what is there, never past it', () => {
        const ledger = createResourceLedger(100);
        ledger.record({ title: 'Greedy', type: 'house', goal: {}, totals: { goldSpend: 400 }, steps: [] });

        expect(ledger.view(context()).gold).toBe(0);
        expect(ledger.view(context()).goldClaims()).toEqual([{ title: 'Greedy', gold: 100 }]);
    });
});

describe('an equipment target', () => {
    const cape = '/items/sinister_cape';

    /**
     * @param {Object} acquisition - What `acquire` should answer
     * @param {Object} [extra] - Further context overrides
     * @returns {Object} A plan for the bare cape
     */
    const planFor = (acquisition, extra = {}) =>
        planGoal(
            { type: 'equipment', itemHrid: cape, enhancementLevel: 0 },
            context({ gold: 1_000_000_000, acquire: () => acquisition, ...extra })
        );

    test('buys the base when buying is cheaper', () => {
        const plan = planFor({ strategy: 'buy', totalCost: 1000, buyPrice: 1000, craftCost: 1500 });

        expect(step(plan, 'base').description).toContain('Buy');
        expect(step(plan, 'base').goldDelta).toBe(-1000);
    });

    test('and crafts it when the same call says crafting is', () => {
        // The only difference is the prices; the flip is the behaviour under test
        const plan = planFor({ strategy: 'craft', totalCost: 900, buyPrice: 1500, craftCost: 900 });

        expect(step(plan, 'base').description).toContain('Craft');
        expect(step(plan, 'base').goldDelta).toBe(-900);
    });

    test('does not quote a free base item when neither market nor recipe can price it', () => {
        const plan = planFor(null);

        expect(step(plan, 'base').description).toContain('cost unknown');
        expect(step(plan, 'base').costKnown).toBe(false);
        expect(plan.totals.costKnown).toBe(false);
        expect(plan.totals.timeKnown).toBe(false);
    });

    test('does not quote a free enhancement when its path cannot be calculated', () => {
        const plan = planGoal(
            { type: 'equipment', itemHrid: cape, enhancementLevel: 5 },
            context({ acquire: () => ({ strategy: 'buy', totalCost: 1000 }), enhance: () => null })
        );

        expect(step(plan, 'enhance').costKnown).toBe(false);
        expect(plan.totals.costKnown).toBe(false);
    });

    test('a finite enhancement quote is still incomplete when one required material has no price', () => {
        const plan = planGoal(
            { type: 'equipment', itemHrid: cape, enhancementLevel: 5 },
            context({
                acquire: () => ({ strategy: 'buy', totalCost: 1000 }),
                enhance: () => ({
                    totalCost: 1400,
                    baseCost: 1000,
                    attempts: 10,
                    totalTimeSeconds: 120,
                    materialBill: [
                        { itemHrid: '/items/enhancement_crystal', count: 4, unitPrice: 100, kind: 'material' },
                        { itemHrid: '/items/mystical_charm', count: 10, unitPrice: 0, kind: 'material' },
                    ],
                }),
            })
        );

        expect(step(plan, 'enhance').description).toContain('cost unknown');
        expect(step(plan, 'enhance').goldDelta).toBe(-400);
        expect(plan.totals.costKnown).toBe(false);
    });

    test('a protection line priced by a partial craft bill leaves the enhancement cost provisional', () => {
        const plan = planGoal(
            { type: 'equipment', itemHrid: cape, enhancementLevel: 5 },
            context({
                acquire: () => ({ strategy: 'buy', totalCost: 1000 }),
                enhance: () => ({
                    totalCost: 1400,
                    baseCost: 1000,
                    attempts: 10,
                    totalTimeSeconds: 120,
                    materialBill: [
                        { itemHrid: '/items/enhancement_crystal', count: 4, unitPrice: 100, kind: 'material' },
                        {
                            itemHrid: '/items/mirror_of_protection',
                            count: 2,
                            unitPrice: 300,
                            kind: 'protection',
                            partial: true,
                        },
                    ],
                }),
            })
        );

        expect(step(plan, 'enhance').costKnown).toBe(false);
        expect(plan.totals.costKnown).toBe(false);
    });

    test('a mirrored refined cape keeps an unpriced plain copy in its bill', () => {
        const refinedCape = '/items/chance_cape_refined';
        const plainCape = '/items/chance_cape';
        const plan = planGoal(
            { type: 'equipment', itemHrid: refinedCape, enhancementLevel: 10 },
            context({
                acquire: () => ({ strategy: 'craft', totalCost: 1000 }),
                enhance: () => ({
                    usedMirror: true,
                    totalCost: 2500,
                    baseCost: 0,
                    attempts: 20,
                    totalTimeSeconds: 240,
                    materialBill: [
                        { itemHrid: refinedCape, count: 1, unitPrice: 1000, kind: 'base' },
                        { itemHrid: plainCape, count: 1, unitPrice: 0, kind: 'base' },
                        { itemHrid: '/items/mystical_charm', count: 5, unitPrice: 300, kind: 'material' },
                    ],
                }),
            })
        );

        expect(step(plan, 'enhance').details.shoppingList).toContainEqual({
            itemHrid: plainCape,
            name: 'chance_cape',
            count: 1,
        });
        expect(step(plan, 'enhance').costKnown).toBe(false);
        expect(step(plan, 'enhance').goldDelta).toBe(-1500);
        expect(plan.totals.goldSpend).toBe(2500);
        expect(step(plan, 'fund').description).toContain('Earn at least');
        expect(plan.warnings).toContain(
            'The full funding requirement is unknown until the missing prices are available.'
        );
    });

    describe('a mirrored plain item needing three +0 copies', () => {
        // +10 mirrored at +10 and +9: the primary leaf is +8, the copies a +8 and a +7. Three +0
        // copies at 1000, 40 crystals at 100 and two mirrors at 500: 3000 + 4000 + 1000
        const mirroredRun = (overrides = {}) => ({
            usedMirror: true,
            baseCost: 0,
            totalCost: 8000,
            attempts: 40,
            totalTimeSeconds: 600,
            protectFrom: 0,
            materialBill: [
                { itemHrid: '/items/enhancement_crystal', count: 40, unitPrice: 100, kind: 'material' },
                { itemHrid: '/items/philosophers_mirror', count: 2, unitPrice: 500, kind: 'mirror' },
                { itemHrid: cape, count: 3, unitPrice: 1000, kind: 'base' },
            ],
            ...overrides,
        });
        const shopped = (plan, hrid) =>
            step(plan, 'enhance').details.shoppingList.find((line) => line.itemHrid === hrid)?.count;

        test('bought from scratch, each copy is charged exactly once', () => {
            const plan = planGoal(
                { type: 'equipment', itemHrid: cape, enhancementLevel: 10 },
                context({
                    gold: 1_000_000,
                    acquire: () => ({ strategy: 'buy', totalCost: 1000 }),
                    enhance: () => mirroredRun(),
                })
            );

            expect(step(plan, 'base').goldDelta).toBe(-1000);
            expect(step(plan, 'enhance').goldDelta).toBe(-7000);
            expect(step(plan, 'enhance').costKnown).toBe(true);
            expect(plan.totals.goldSpend).toBe(8000);
            expect(plan.totals.costKnown).toBe(true);
            expect(shopped(plan, cape)).toBe(2);
            expect(shopped(plan, '/items/philosophers_mirror')).toBe(2);
        });

        test('with a +0 already held, only the two extra copies are bought', () => {
            const plan = planGoal(
                { type: 'equipment', itemHrid: cape, enhancementLevel: 10 },
                context({ gold: 1_000_000, ownedEnhancementLevel: () => 0, enhance: () => mirroredRun() })
            );

            expect(step(plan, 'base').done).toBe(true);
            expect(step(plan, 'enhance').goldDelta).toBe(-7000);
            expect(plan.totals.goldSpend).toBe(7000);
            expect(shopped(plan, cape)).toBe(2);
        });

        test('the primary copy comes out at the price its leaf carries, not the bill +0 price', () => {
            // The leaves were costed with a 1200 base while the bill quotes +0 at 1000
            const plan = planGoal(
                { type: 'equipment', itemHrid: cape, enhancementLevel: 10 },
                context({
                    gold: 1_000_000,
                    ownedEnhancementLevel: () => 0,
                    enhance: () => mirroredRun({ totalCost: 8600, primaryBaseCost: 1200 }),
                })
            );

            expect(step(plan, 'enhance').goldDelta).toBe(-7400);
        });
    });

    test('costs the enhancement run through the real Markov chain', () => {
        // +0 → +2 at level == item level: E0 = 20/3 attempts, hand-solved in the
        // enhancement calculator's own tests
        const materialPerAttempt = 300;
        const baseCost = 1000;

        const plan = planGoal(
            { type: 'equipment', itemHrid: cape, enhancementLevel: 2 },
            context({
                gold: 1_000_000_000,
                acquire: () => ({ strategy: 'buy', totalCost: baseCost, buyPrice: baseCost, craftCost: null }),
                enhance: ({ targetLevel, startLevel }) => {
                    const run = calculateEnhancement({
                        enhancingLevel: 50,
                        itemLevel: 50,
                        toolBonus: 0,
                        speedBonus: 0,
                        targetLevel,
                        startLevel,
                    });
                    return {
                        attempts: run.attempts,
                        totalTimeSeconds: run.totalTime,
                        materialCost: run.attempts * materialPerAttempt,
                        protectionCost: 0,
                        protectionCount: 0,
                        protectFrom: 0,
                        baseCost,
                        totalCost: baseCost + run.attempts * materialPerAttempt,
                    };
                },
            })
        );

        const enhance = step(plan, 'enhance');
        expect(enhance.details.attempts).toBeCloseTo(20 / 3, 6);
        // The base is bought by its own step, so the run must not be billed for it again
        expect(enhance.goldDelta).toBeCloseTo(-((20 / 3) * materialPerAttempt), 6);
        expect(step(plan, 'base').goldDelta).toBe(-baseCost);
        expect(plan.totals.goldSpend).toBeCloseTo(baseCost + (20 / 3) * materialPerAttempt, 6);
    });

    test('an item already owned at the target level needs no steps', () => {
        const plan = planGoal(
            { type: 'equipment', itemHrid: cape, enhancementLevel: 10 },
            context({ ownedEnhancementLevel: () => 12 })
        );

        expect(plan.satisfied).toBe(true);
        expect(plan.steps.every((entry) => entry.done)).toBe(true);
        expect(plan.totals.goldSpend).toBe(0);
    });

    test('a base already held is struck through rather than dropped', () => {
        const plan = planGoal(
            { type: 'equipment', itemHrid: cape, enhancementLevel: 5 },
            context({
                gold: 1_000_000,
                ownedEnhancementLevel: () => 0,
                enhance: () => ({ attempts: 10, totalTimeSeconds: 120, totalCost: 500, baseCost: 0, protectFrom: 0 }),
            })
        );

        // The step is still there — that is what makes it the same plan
        expect(step(plan, 'base').done).toBe(true);
        expect(step(plan, 'base').goldDelta).toBe(0);
        expect(step(plan, 'enhance').done).toBe(false);
        expect(plan.totals.stepsDone).toBe(1);
    });

    test('a craft the character cannot perform becomes a level step first', () => {
        const plan = planGoal(
            { type: 'equipment', itemHrid: cape, enhancementLevel: 0 },
            context({
                gold: 1_000_000,
                skill: () => ({ level: 40, experience: 40_000 }),
                acquire: () => ({
                    strategy: 'craft',
                    totalCost: 900,
                    buyPrice: 5000,
                    craftCost: 900,
                    actionHrid: '/actions/crafting/sinister_cape',
                    requires: [{ skillHrid: '/skills/crafting', level: 70 }],
                }),
                xpRates: () => [
                    {
                        label: 'Sinister Cape',
                        requiredLevel: 1,
                        xpPerHour: 10_000,
                        xpPerAction: 100,
                        actionTime: 10,
                        totalEfficiency: 0,
                        goldPerHour: 0,
                    },
                ],
            })
        );

        const ids = plan.steps.map((entry) => entry.id);
        expect(ids).toContain('train-crafting');
        expect(ids.indexOf('train-crafting')).toBeLessThan(ids.indexOf('base'));
        expect(step(plan, 'train-crafting').description).toContain('Crafting 70');
    });

    test('an Action Level tea makes a craft the bare skill level would allow an unmet prerequisite', () => {
        const craftPlan = (requires, level) =>
            planGoal(
                { type: 'equipment', itemHrid: cape, enhancementLevel: 0 },
                context({
                    gold: 1_000_000,
                    skill: () => ({ level, experience: 0 }),
                    acquire: () => ({
                        strategy: 'craft',
                        totalCost: 900,
                        buyPrice: 5000,
                        craftCost: 900,
                        actionHrid: '/actions/crafting/sinister_cape',
                        requires,
                    }),
                    xpRates: () => [
                        {
                            label: 'Sinister Cape',
                            requiredLevel: 1,
                            xpPerHour: 10_000,
                            xpPerAction: 100,
                            actionTime: 10,
                            totalEfficiency: 0,
                            goldPerHour: 0,
                        },
                    ],
                })
            );
        const artisan = { skillHrid: '/skills/crafting', level: 10, teaSkillLevelBonus: 0, actionLevelBonus: 6.4 };

        // Raw level 10 meets a level-10 recipe, but Artisan Tea makes it level 16 to start
        const blocked = craftPlan([artisan], 10);
        expect(step(blocked, 'train-crafting')).toBeTruthy();
        expect(step(blocked, 'train-crafting').description).toContain('Crafting 16');
        expect(step(blocked, 'base').prerequisites).toContain('train-crafting');
        // At 16 the tea no longer blocks the start
        expect(step(craftPlan([artisan], 16), 'train-crafting')).toBeUndefined();
        // A skill-level tea lifts the level: +3 means 13 is enough, 12 is not
        const lifted = { ...artisan, teaSkillLevelBonus: 3 };
        expect(step(craftPlan([lifted], 13), 'train-crafting')).toBeUndefined();
        expect(step(craftPlan([lifted], 12), 'train-crafting').description).toContain('Crafting 13');
        // No bonus fields at all (an older caller): the bare level, as before
        expect(step(craftPlan([{ skillHrid: '/skills/crafting', level: 10 }], 10), 'train-crafting')).toBeUndefined();
    });

    test('a plan that spends more than is held earns the shortfall first', () => {
        const plan = planGoal(
            { type: 'equipment', itemHrid: cape, enhancementLevel: 0 },
            context({
                gold: 200,
                acquire: () => ({ strategy: 'buy', totalCost: 1000, buyPrice: 1000, craftCost: null }),
                goldRates: () => [{ label: 'Milking', goldPerHour: 400 }],
            })
        );

        const ids = plan.steps.map((entry) => entry.id);
        expect(ids[0]).toBe('fund');
        expect(step(plan, 'fund').goldDelta).toBe(800);
        expect(step(plan, 'fund').timeHours).toBeCloseTo(2, 6);
        expect(step(plan, 'base').prerequisites).toContain('fund');
    });

    test('and does not, when the coins are already there', () => {
        const plan = planGoal(
            { type: 'equipment', itemHrid: cape, enhancementLevel: 0 },
            context({
                gold: 5000,
                acquire: () => ({ strategy: 'buy', totalCost: 1000, buyPrice: 1000, craftCost: null }),
                goldRates: () => [{ label: 'Milking', goldPerHour: 400 }],
            })
        );

        expect(plan.steps.map((entry) => entry.id)).not.toContain('fund');
    });
});

describe('a skill target', () => {
    const rate = (label, xpPerHour, requiredLevel = 1, extra = {}) => ({
        label,
        requiredLevel,
        xpPerHour,
        xpPerAction: 100,
        actionTime: 10,
        totalEfficiency: 0,
        goldPerHour: 0,
        ...extra,
    });

    test('picks the fastest action the level already allows', () => {
        const plan = planGoal(
            { type: 'skill', skillHrid: '/skills/cooking', targetLevel: 60 },
            context({
                skill: () => ({ level: 50, experience: 50_000 }),
                xpRates: () => [rate('Slow', 1000), rate('Locked', 99_999, 80), rate('Best available', 5000)],
            })
        );

        expect(step(plan, 'train').details.rate.label).toBe('Best available');
    });

    test('a level already reached comes back done', () => {
        const plan = planGoal(
            { type: 'skill', skillHrid: '/skills/cooking', targetLevel: 40 },
            context({ skill: () => ({ level: 50, experience: 50_000 }) })
        );

        expect(plan.satisfied).toBe(true);
        expect(step(plan, 'train').done).toBe(true);
    });

    test('a flat rate is timed straight off experience per hour', () => {
        // 10 levels at 1,000 experience each, from a standing start of 50,000
        const plan = planGoal(
            { type: 'skill', skillHrid: '/skills/enhancing', targetLevel: 60 },
            context({
                skill: () => ({ level: 50, experience: 50_000 }),
                xpRates: () => [rate('Cheese Sword +0 → +5', 5000, 1, { flatRate: true })],
            })
        );

        expect(step(plan, 'train').timeHours).toBeCloseTo(10_000 / 5000, 6);
    });

    test('carries what the grind costs, when it costs', () => {
        const plan = planGoal(
            { type: 'skill', skillHrid: '/skills/enhancing', targetLevel: 60 },
            context({
                gold: 1_000_000,
                skill: () => ({ level: 50, experience: 50_000 }),
                xpRates: () => [rate('Burning coins', 5000, 1, { flatRate: true, goldPerHour: -100_000 })],
            })
        );

        expect(step(plan, 'train').goldDelta).toBeCloseTo(-200_000, 6);
    });
});

describe('a skill target - what training costs', () => {
    const cooking = '/skills/cooking';
    // 1000 xp for level 1 -> 2 at 1000 xp/hour: exactly one hour
    const rate = (extra = {}) => ({
        label: 'Cook Stew',
        requiredLevel: 1,
        xpPerHour: 1000,
        xpPerAction: 100,
        actionTime: 10,
        totalEfficiency: 0,
        flatRate: true,
        goldKnown: true,
        ...extra,
    });
    const plan = (rates, gold = 0) =>
        planGoal(
            { type: 'skill', skillHrid: cooking, targetLevel: 2 },
            context({ gold, skill: () => ({ level: 1, experience: 1000 }), xpRates: () => rates })
        );

    test('a fully priced loss is a signed negative delta and is not free with no gold', () => {
        const result = plan([rate({ goldPerHour: -50_000 })]);
        const train = step(result, 'train');
        expect(train.goldDelta).toBeCloseTo(-50_000, 6);
        expect(train.costKnown).toBe(true);
        expect(step(result, 'fund')?.goldDelta).toBeCloseTo(50_000, 6);
        expect(summarize(result.steps).goldSpend).toBeGreaterThan(0);
    });

    test('a loss covered by held gold needs no funding step', () => {
        const result = plan([rate({ goldPerHour: -50_000 })], 1_000_000);
        expect(step(result, 'train').goldDelta).toBeCloseTo(-50_000, 6);
        expect(step(result, 'fund')).toBeUndefined();
    });

    test('a genuinely zero margin is a known zero', () => {
        const result = plan([rate({ goldPerHour: 0 })]);
        expect(step(result, 'train').goldDelta).toBe(0);
        expect(step(result, 'train').costKnown).toBe(true);
        expect(step(result, 'fund')).toBeUndefined();
    });

    test('a positive margin earns', () => {
        const result = plan([rate({ goldPerHour: 20_000 })]);
        expect(step(result, 'train').goldDelta).toBeCloseTo(20_000, 6);
    });

    test('a margin that could not be priced is unknown, not free', () => {
        const result = plan([rate({ goldPerHour: null, goldKnown: false })]);
        const train = step(result, 'train');
        expect(train.costKnown).toBe(false);
        expect(summarize(result.steps).costKnown).toBe(false);
        expect(result.warnings.join(' ')).toContain('unknown');
    });
});

describe('a skill target - costing a climb that spans levels', () => {
    // Efficiency starts at 50 and gains a point per level, so later cycles are shorter
    // while the completions (and what each consumes) are not
    const rate = (extra = {}) => ({
        label: 'Cook Stew',
        requiredLevel: 1,
        xpPerHour: 36_000,
        xpPerAction: 100,
        actionTime: 10,
        totalEfficiency: 50,
        actionsPerHour: 540,
        goldPerHour: -54_000,
        goldKnown: true,
        ...extra,
    });
    const plan = (target, rates) =>
        planGoal(
            { type: 'skill', skillHrid: '/skills/cooking', targetLevel: target },
            context({ gold: 1e9, skill: () => ({ level: 1, experience: 1000 }), xpRates: () => rates })
        );

    test('a loss scales with the completions needed, not with the shrinking duration', () => {
        const train = step(plan(10, [rate()]), 'train');
        const perCompletion = -54_000 / 540;
        expect(train.details.actionsNeeded).toBeGreaterThan(0);
        expect(train.goldDelta).toBeCloseTo(perCompletion * train.details.actionsNeeded, 6);
        // The old figure: starting-level hourly margin times the efficiency-shortened time
        expect(train.goldDelta).toBeLessThan(-54_000 * train.timeHours);
    });

    test('a profit is costed the same way', () => {
        const train = step(plan(10, [rate({ goldPerHour: 54_000 })]), 'train');
        expect(train.goldDelta).toBeCloseTo(100 * train.details.actionsNeeded, 6);
    });

    test('a single level agrees with the duration figure to within one cycle', () => {
        const train = step(plan(2, [rate()]), 'train');
        expect(train.goldDelta).toBeCloseTo((-54_000 / 540) * train.details.actionsNeeded, 6);
        // The duration is rounded up to whole cycles, which is all that separates them
        const oneCycle = (54_000 * 10) / 3600;
        expect(Math.abs(train.goldDelta - -54_000 * train.timeHours)).toBeLessThanOrEqual(oneCycle);
    });

    test('a market cap on the sales is an hourly limit, not a per-completion one', () => {
        // 54k/hr of sales at the starting pace, of which the market absorbs 5.4k/hr; costs are nil
        const capped = rate({ goldPerHour: 5_400, saleProceedsPerHour: 54_000, saleCapPerHour: 5_400 });
        const train = step(plan(10, [capped]), 'train');
        const n = train.details.actionsNeeded;
        // Efficiency shortens the climb, so n completions would sell more than the market takes in the time
        expect((54_000 / 540) * n).toBeGreaterThan(5_400 * train.timeHours);
        expect(train.goldDelta).toBeCloseTo(5_400 * train.timeHours, 6);
        // The per-completion figure would have credited this
        expect(train.goldDelta).toBeLessThan((5_400 / 540) * n);
    });

    test('a cap that does not bind leaves the per-completion figure alone', () => {
        const loose = rate({ goldPerHour: 54_000, saleProceedsPerHour: 54_000, saleCapPerHour: 54_000 });
        const train = step(plan(10, [loose]), 'train');
        expect(train.goldDelta).toBeCloseTo(100 * train.details.actionsNeeded, 6);
    });

    test('a single level with a cap agrees with the hourly limit to within one cycle', () => {
        const capped = rate({ goldPerHour: 5_400, saleProceedsPerHour: 54_000, saleCapPerHour: 5_400 });
        const train = step(plan(2, [capped]), 'train');
        const oneCycle = (5_400 * 10) / 3600;
        expect(Math.abs(train.goldDelta - 5_400 * train.timeHours)).toBeLessThanOrEqual(oneCycle + 1e-6);
    });

    test('sales counted without a market check carry a warning', () => {
        const unchecked = rate({ goldPerHour: 54_000, saleUnmeasured: 'Expert Coffee Crate' });
        expect(plan(10, [unchecked]).warnings.join(' ')).toMatch(/Expert Coffee Crate could not be checked/);
        expect(plan(10, [rate({ goldPerHour: 54_000 })]).warnings.join(' ')).not.toMatch(/could not be checked/);
    });

    test('an unknown margin stays unknown, never zero', () => {
        const result = plan(10, [rate({ goldPerHour: null, goldKnown: false })]);
        expect(step(result, 'train').goldDelta).toBe(0);
        expect(step(result, 'train').costKnown).toBe(false);
    });

    test('a per-hour drink bill follows the duration while materials follow the completions', () => {
        // -54,000/hr in all: 18,000 of it is drinks, the other -36,000 is materials net of sales
        const train = step(plan(10, [rate({ drinkCostPerHour: 18_000 })]), 'train');
        const expected = (-36_000 / 540) * train.details.actionsNeeded - 18_000 * train.timeHours;
        expect(train.goldDelta).toBeCloseTo(expected, 6);
        // Charging the drinks per completion would have billed them for the starting pace
        expect(train.goldDelta).toBeGreaterThan((-54_000 / 540) * train.details.actionsNeeded);
    });

    test('with no drink bill the result is the per-completion figure', () => {
        const train = step(plan(10, [rate({ drinkCostPerHour: 0 })]), 'train');
        expect(train.goldDelta).toBeCloseTo((-54_000 / 540) * train.details.actionsNeeded, 6);
    });

    test('an unknown margin with a drink bill stays unknown', () => {
        const result = plan(10, [rate({ goldPerHour: null, goldKnown: false, drinkCostPerHour: 18_000 })]);
        expect(step(result, 'train').goldDelta).toBe(0);
        expect(step(result, 'train').costKnown).toBe(false);
    });

    test('a rate without completions per hour falls back to the duration', () => {
        const train = step(plan(10, [rate({ actionsPerHour: undefined })]), 'train');
        expect(train.goldDelta).toBeCloseTo(-54_000 * train.timeHours, 6);
    });
});

describe('a skill target - the coins needed to start the first completion', () => {
    // Level 1 -> 2 is 10 completions at 540 an hour
    const rate = (extra = {}) => ({
        label: 'Cook Stew',
        requiredLevel: 1,
        xpPerHour: 54_000,
        xpPerAction: 100,
        actionTime: 10,
        totalEfficiency: 50,
        actionsPerHour: 540,
        goldPerHour: -54_000,
        goldKnown: true,
        upfrontCost: 0,
        ...extra,
    });
    const plan = (rates, gold) =>
        planGoal(
            { type: 'skill', skillHrid: '/skills/cooking', targetLevel: 2 },
            context({ gold, skill: () => ({ level: 1, experience: 1000 }), xpRates: () => rates })
        );

    test('a small net loss on expensive inputs still needs the inputs in hand', () => {
        // 100K of materials sells back for 99K: a 1K loss, and the 100K has to be in hand first
        const result = plan([rate({ upfrontCost: 100_000 })], 0);
        const train = step(result, 'train');
        expect(train.goldDelta).toBeCloseTo(-1000, 6);
        expect(step(result, 'fund')?.details.shortfall).toBeCloseTo(101_000, 6);
    });

    test('the startup bill and the losses booked before the last purchase are both carried', () => {
        // Ten completions each buying 100K and returning 99.9K: 100K covers the first,
        // but the second needs the 99.9K that came back plus what the first lost
        const result = plan([rate({ upfrontCost: 100_000 })], 40_000);
        expect(step(result, 'fund')?.details.shortfall).toBeCloseTo(61_000, 6);
    });

    test('coins between the startup bill and the full requirement still fall short', () => {
        const result = plan([rate({ upfrontCost: 100_000 })], 100_500);
        expect(step(result, 'fund')?.details.shortfall).toBeCloseTo(500, 6);
    });

    test('enough coins to start needs no extra funding', () => {
        const result = plan([rate({ upfrontCost: 100_000 })], 150_000);
        expect(step(result, 'fund')).toBeUndefined();
    });

    test('a profitable recipe with expensive inputs still needs the startup with no coins', () => {
        const result = plan([rate({ upfrontCost: 100_000, goldPerHour: 54_000 })], 0);
        expect(step(result, 'train').goldDelta).toBeGreaterThan(0);
        expect(step(result, 'fund')?.details.shortfall).toBeCloseTo(100_000, 6);
    });

    test('a loss larger than the startup bill is funded on top of it', () => {
        const result = plan([rate({ upfrontCost: 100, goldPerHour: -540_000 })], 0);
        expect(step(result, 'fund')?.details.shortfall).toBeCloseTo(10_100, 6);
    });

    test('an action with no inputs is unaffected', () => {
        const result = plan([rate()], 0);
        expect(step(result, 'fund')?.details.shortfall).toBeCloseTo(1000, 6);
    });

    test('an unpriced margin stays unknown rather than being funded as free or as its inputs', () => {
        const result = plan([rate({ goldPerHour: null, goldKnown: false, upfrontCost: 100_000 })], 0);
        expect(step(result, 'train').costKnown).toBe(false);
        expect(step(result, 'fund')).toBeUndefined();
    });
});

describe('a skill target - which actions the level allows', () => {
    const rate = (extra = {}) => ({
        label: 'Cook Stew',
        requiredLevel: 45,
        xpPerHour: 1000,
        xpPerAction: 100,
        actionTime: 10,
        totalEfficiency: 0,
        goldPerHour: 0,
        goldKnown: true,
        ...extra,
    });
    const plan = (level, rates) =>
        planGoal(
            { type: 'skill', skillHrid: '/skills/cooking', targetLevel: level + 1 },
            context({ skill: () => ({ level, experience: level * 1000 }), xpRates: () => rates })
        );

    test('Artisan Tea raises the requirement: level 50 cannot start 45 + 6', () => {
        const result = plan(50, [rate({ actionLevelBonus: 6 })]);
        expect(step(result, 'train').details.rate).toBeNull();
        expect(result.warnings.join(' ')).toContain('could be costed');
    });

    test('level 51 can start 45 + 6', () => {
        const result = plan(51, [rate({ actionLevelBonus: 6 })]);
        expect(step(result, 'train').details.rate.label).toBe('Cook Stew');
    });

    test('with no tea the raw requirement applies', () => {
        expect(step(plan(50, [rate()]), 'train').details.rate.label).toBe('Cook Stew');
        expect(step(plan(44, [rate()]), 'train').details.rate).toBeNull();
    });

    test('a skill-level tea raises the level, an Action Level tea raises the requirement', () => {
        // 49 + 2 skill-level bonus = 51 clears 45 + 6
        expect(
            step(plan(49, [rate({ actionLevelBonus: 6, teaSkillLevelBonus: 2 })]), 'train').details.rate
        ).not.toBeNull();
        // 49 + 1 = 50 does not
        expect(step(plan(49, [rate({ actionLevelBonus: 6, teaSkillLevelBonus: 1 })]), 'train').details.rate).toBeNull();
    });
});

describe('a house room target', () => {
    const observatory = '/house_rooms/observatory';

    test('bills the materials it is short of and the coins on top', () => {
        const plan = planGoal(
            { type: 'house', roomHrid: observatory, targetLevel: 8 },
            context({
                gold: 1_000_000_000,
                houseLevel: () => 6,
                owned: (hrid) => (hrid === '/items/cheese' ? 100 : 0),
                houseCost: () => ({
                    coins: 5_000_000,
                    totalValue: 9_000_000,
                    materials: [
                        { itemHrid: '/items/cheese', count: 40, marketPrice: 1000, totalValue: 40_000 },
                        { itemHrid: '/items/log', count: 50, marketPrice: 2000, totalValue: 100_000 },
                    ],
                }),
            })
        );

        // The cheese is already in the bag, so only the logs are a purchase
        expect(step(plan, 'materials').goldDelta).toBe(-100_000);
        expect(step(plan, 'materials').details.materials.map((entry) => entry.itemHrid)).toEqual(['/items/log']);
        expect(step(plan, 'build').goldDelta).toBe(-5_000_000);
        expect(plan.totals.goldSpend).toBe(5_100_000);
    });

    test.each([
        [false, 'Buy 1 material for', -100_000],
        [true, 'Gather or get 1 material for', -0],
    ])('Iron Cow Mode %s: the material step', (ironCow, words, goldDelta) => {
        const plan = planGoal(
            { type: 'house', roomHrid: observatory, targetLevel: 7 },
            context({
                noMarket: () => ironCow,
                houseLevel: () => 6,
                houseCost: () => ({
                    coins: 1000,
                    materials: [{ itemHrid: '/items/log', count: 50, marketPrice: 2000, totalValue: 100_000 }],
                }),
            })
        );

        expect(step(plan, 'materials').description).toContain(words);
        expect(step(plan, 'materials').goldDelta).toBe(goldDelta);
    });

    test('Iron Cow Mode: the coin step names only the coins still needed', () => {
        const plan = planGoal(
            { type: 'house', roomHrid: observatory, targetLevel: 7 },
            context({
                noMarket: () => true,
                gold: 0,
                houseLevel: () => 6,
                houseCost: () => ({ coins: 1000, materials: [] }),
            })
        );

        expect(step(plan, 'fund').description).toMatch(/^Earn \S+ more coins$/);
        expect([plan.confidence.note, ...plan.warnings].join(' ')).not.toMatch(/market|price/i);
    });

    test('materials already held mark their step done', () => {
        const plan = planGoal(
            { type: 'house', roomHrid: observatory, targetLevel: 7 },
            context({
                gold: 1_000_000_000,
                houseLevel: () => 6,
                owned: () => 1000,
                houseCost: () => ({
                    coins: 1000,
                    totalValue: 2000,
                    materials: [{ itemHrid: '/items/cheese', count: 40, marketPrice: 1000, totalValue: 40_000 }],
                }),
            })
        );

        expect(step(plan, 'materials').done).toBe(true);
        expect(step(plan, 'build').prerequisites).toContain('materials');
    });

    test('a room already at the target needs nothing', () => {
        const plan = planGoal(
            { type: 'house', roomHrid: observatory, targetLevel: 5 },
            context({ houseLevel: () => 8 })
        );

        expect(plan.satisfied).toBe(true);
        expect(step(plan, 'build').done).toBe(true);
    });

    test('marks a missing house cost as unknown instead of a free upgrade', () => {
        const plan = planGoal(
            { type: 'house', roomHrid: observatory, targetLevel: 7 },
            context({ houseLevel: () => 6, houseCost: () => null })
        );

        expect(step(plan, 'build').description).toContain('cost unknown');
        expect(plan.totals.costKnown).toBe(false);
    });

    test('treats an unlisted house material with no vendor price as an unknown purchase', () => {
        const plan = planGoal(
            { type: 'house', roomHrid: observatory, targetLevel: 7 },
            context({
                houseLevel: () => 6,
                owned: () => 0,
                houseCost: () => ({
                    coins: 1000,
                    materials: [{ itemHrid: '/items/plank', count: 20, marketPrice: 0, totalValue: 0 }],
                }),
            })
        );

        expect(step(plan, 'materials').costKnown).toBe(false);
        expect(step(plan, 'materials').description).toContain('price unknown');
        expect(plan.totals.goldSpend).toBe(1000);
        expect(plan.totals.costKnown).toBe(false);
    });
});

describe('orderSteps', () => {
    const node = (id, prerequisites = []) => ({ id, prerequisites, done: false, goldDelta: 0, timeHours: 0 });

    test('puts prerequisites first', () => {
        const ordered = orderSteps([node('c', ['b']), node('a'), node('b', ['a'])]);
        expect(ordered.map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
    });

    test('leaves independent steps in the order they were emitted', () => {
        const ordered = orderSteps([node('x'), node('y'), node('z')]);
        expect(ordered.map((entry) => entry.id)).toEqual(['x', 'y', 'z']);
    });

    test('keeps a step whose prerequisite is not in the list', () => {
        const ordered = orderSteps([node('only', ['missing'])]);
        expect(ordered.map((entry) => entry.id)).toEqual(['only']);
    });

    test('a cycle loses nothing', () => {
        const ordered = orderSteps([node('a', ['b']), node('b', ['a'])]);
        expect(ordered.map((entry) => entry.id).sort()).toEqual(['a', 'b']);
    });
});

describe('summarize', () => {
    test('totals only what is left to do', () => {
        const totals = summarize([
            { done: true, goldDelta: -500, timeHours: 5 },
            { done: false, goldDelta: 1000, timeHours: 2 },
            { done: false, goldDelta: -300, timeHours: 1 },
        ]);

        expect(totals).toMatchObject({
            goldEarn: 1000,
            goldSpend: 300,
            netGold: 700,
            timeHours: 3,
            timeKnown: true,
            stepsDone: 1,
            stepCount: 3,
        });
    });

    test('an untimeable step makes the total a floor rather than a figure', () => {
        expect(summarize([{ done: false, goldDelta: 0, timeHours: null }]).timeKnown).toBe(false);
    });
});

describe('the confidence note', () => {
    test('says the numbers move with the market', () => {
        const plan = planGoal({ type: 'gold', amount: 100 }, context({ gold: 0 }));
        expect(plan.confidence.priceDependent).toBe(true);
        expect(plan.confidence.note).toMatch(/market/i);
    });

    test('carries whatever the context has to say about its prices', () => {
        const plan = planGoal({ type: 'gold', amount: 100 }, context({ gold: 500, pricingNote: 'Priced at 10:00.' }));
        expect(plan.confidence.note).toBe('Priced at 10:00.');
    });
});

describe('a shortfall that is somebody else’s claim', () => {
    const observatory = '/house_rooms/observatory';

    /**
     * @param {Object} [overrides] - Context fields to replace
     * @returns {Object} A house-goal plan over 500 logs held and 200 wanted
     */
    const housePlan = (overrides = {}) =>
        planGoal(
            { type: 'house', roomHrid: observatory, targetLevel: 8 },
            context({
                gold: 1_000_000_000,
                houseLevel: () => 6,
                itemName: () => 'Log',
                houseCost: () => ({
                    coins: 0,
                    totalValue: 400_000,
                    materials: [{ itemHrid: '/items/log', count: 200, marketPrice: 2000, totalValue: 400_000 }],
                }),
                ...overrides,
            })
        );

    test('the goal asks what is available to IT, by its own id', () => {
        const asked = [];
        housePlan({
            owned: (hrid, goalId) => {
                asked.push([hrid, goalId]);
                return 500;
            },
        });
        expect(asked).toHaveLength(1);
        expect(asked[0][0]).toBe('/items/log');
        expect(typeof asked[0][1]).toBe('string');
    });

    test('a provider that ignores the reservation ledger plans exactly as before', () => {
        const plan = housePlan({ owned: () => 500 });
        expect(step(plan, 'materials').done).toBe(true);
        expect(plan.warnings).toEqual([]);
    });

    test('another plan’s claim turns a full bag into a shortfall, and the line says whose', () => {
        const plan = housePlan({
            // 500 held, 400 claimed elsewhere
            owned: () => 100,
            reservationNote: (short) => `${short} short — 400 reserved by "Goal: Cheese sword"`,
        });

        expect(step(plan, 'materials').details.materials[0].missing).toBe(100);
        expect(plan.warnings).toEqual(['Log: 100 short — 400 reserved by "Goal: Cheese sword"']);
    });

    test('no note means no line, so nothing is said about an ordinary shortfall', () => {
        const plan = housePlan({ owned: () => 100, reservationNote: () => '' });
        expect(plan.warnings).toEqual([]);
    });

    test('a plan claims what it needs in full, not only what it is short of', () => {
        const plan = housePlan({ owned: () => 150 });
        expect(reservationLines(plan)).toEqual([{ itemHrid: '/items/log', count: 200 }]);
    });

    test('held materials stay claimed until the upgrade that consumes them has been built', () => {
        const plan = housePlan({ owned: () => 500 });
        expect(step(plan, 'materials').done).toBe(true);
        expect(step(plan, 'build').done).toBe(false);
        expect(reservationLines(plan)).toEqual([{ itemHrid: '/items/log', count: 200 }]);
    });

    test('an enhancement still to run claims what it expects to consume, and a done one nothing', () => {
        const shoppingList = [
            { itemHrid: '/items/log', name: 'log', count: 40 },
            { itemHrid: '/items/glue', name: 'glue', count: 3 },
        ];
        const run = { id: 'enhance', kind: 'enhance', done: false, details: { shoppingList } };
        expect(reservationLines({ steps: [run] })).toEqual([
            { itemHrid: '/items/log', count: 40 },
            { itemHrid: '/items/glue', count: 3 },
        ]);
        expect(reservationLines({ steps: [{ ...run, done: true }] })).toEqual([]);
    });

    test('a planned enhancement goal claims its whole bill, held or not', () => {
        const enhance = () => ({
            attempts: 80,
            totalCost: 5000,
            baseCost: 1000,
            totalTimeSeconds: 600,
            materialBill: [
                { itemHrid: '/items/cape', name: 'cape', kind: 'base', count: 1, unitPrice: 1000 },
                { itemHrid: '/items/log', name: 'log', kind: 'material', count: 41.3, unitPrice: 5 },
            ],
        });
        const plan = planGoal(
            normalizeGoal({ type: 'equipment', itemHrid: '/items/cape', enhancementLevel: 5 }),
            context({ acquire: () => ({ strategy: 'buy', totalCost: 1000 }), enhance, owned: () => 30 })
        );
        expect(reservationLines(plan)).toContainEqual({ itemHrid: '/items/log', count: 42 });
    });

    test('the furthest of two goals on one item claims it, whichever is listed first', () => {
        const goalPlan = (id, enhancementLevel, count) => ({
            goalId: id,
            goal: { id, type: 'equipment', itemHrid: '/items/cape', enhancementLevel },
            steps: [{ id: 'materials', done: false, details: { materials: [{ itemHrid: '/items/log', count }] } }],
        });
        const plus5 = goalPlan('a', 5, 500);
        const plus10 = goalPlan('b', 10, 1000);
        for (const plans of [
            [plus5, plus10],
            [plus10, plus5],
        ]) {
            const claims = reservationClaims(plans).flatMap((claim) => claim.lines);
            expect(claims).toEqual([{ itemHrid: '/items/log', count: 1000 }]);
        }
    });

    test('a plan with nothing left to do claims nothing', () => {
        const plan = housePlan({ owned: () => 500, houseLevel: () => 8 });
        expect(plan.satisfied).toBe(true);
        expect(reservationLines(plan)).toEqual([]);
    });

    test('a done step nothing depends on claims nothing', () => {
        const done = { id: 'a', done: true, details: { allMaterials: [{ itemHrid: '/items/log', count: 5 }] } };
        const open = { id: 'b', done: false, prerequisites: [], details: {} };
        expect(reservationLines({ steps: [done, open] })).toEqual([]);
        expect(reservationLines({ steps: [done, { ...open, prerequisites: ['a'] }] })).toEqual([
            { itemHrid: '/items/log', count: 5 },
        ]);
    });
});

describe('two goals in one plan share the held stock, in the order listed', () => {
    const observatory = '/house_rooms/observatory';
    const gym = '/house_rooms/gym';

    /**
     * Two house goals that each need 400 logs, over a bag of 500.
     * @param {Object} [overrides] - Context fields to replace
     * @returns {Array<Object>} The two plans
     */
    const bothGoals = (overrides = {}) =>
        planGoals(
            [
                { id: 'a', type: 'house', roomHrid: observatory, targetLevel: 8 },
                { id: 'b', type: 'house', roomHrid: gym, targetLevel: 8 },
            ],
            context({
                gold: 1_000_000_000,
                houseLevel: () => 6,
                itemName: () => 'Log',
                owned: () => 500,
                houseCost: () => ({
                    coins: 0,
                    totalValue: 800_000,
                    materials: [{ itemHrid: '/items/log', count: 400, marketPrice: 2000, totalValue: 800_000 }],
                }),
                ...overrides,
            })
        );

    test('the first goal has the stock and the second is short of what it left, with the reservation ledger off', () => {
        const [first, second] = bothGoals();

        expect(step(first, 'materials').done).toBe(true);
        expect(step(second, 'materials').done).toBe(false);
        expect(step(second, 'materials').details.materials[0].missing).toBe(300);
        expect(second.warnings.join(' ')).toContain('held for "');
    });

    test('with the ledger on the stored claims already cover it, so nothing is taken twice', () => {
        const [first, second] = bothGoals({ reservationsOn: () => true });

        expect(step(first, 'materials').done).toBe(true);
        expect(step(second, 'materials').done).toBe(true);
    });

    test('a goal that needs none of the item is untouched', () => {
        const [, second] = bothGoals({
            houseCost: (room) => ({
                coins: 0,
                totalValue: 1,
                materials:
                    room === observatory
                        ? [{ itemHrid: '/items/log', count: 400, marketPrice: 2000, totalValue: 1 }]
                        : [{ itemHrid: '/items/plank', count: 5, marketPrice: 10, totalValue: 50 }],
            }),
            owned: () => 5,
        });

        expect(step(second, 'materials').done).toBe(true);
    });
});

describe('a skill target - recurring teas on an enhancing climb', () => {
    const enhancing = '/skills/enhancing';
    const BLESSED = '/items/blessed_tea';
    // One hour of enhancing at 12 teas an hour, a tea costing 1,000, 5,000 an hour in materials
    const rate = (extra = {}) => ({
        label: 'Sword +0 → +5',
        requiredLevel: 1,
        xpPerHour: 1000,
        xpPerAction: 100,
        actionTime: 10,
        totalEfficiency: 0,
        flatRate: true,
        goldKnown: true,
        goldPerHour: -17_000,
        drinkCostPerHour: 12_000,
        teaBill: [{ itemHrid: BLESSED, perHour: 12, unitPrice: 1000 }],
        ...extra,
    });
    const plan = (held, rates = [rate()], gold = 0) =>
        planGoal(
            { type: 'skill', skillHrid: enhancing, targetLevel: 2 },
            context({
                gold,
                skill: () => ({ level: 1, experience: 1000 }),
                xpRates: () => rates,
                owned: (hrid) => (hrid === BLESSED ? held : 0),
            })
        );

    test('one tea held toward twelve: the other eleven are bought and the held one is reserved', () => {
        const result = plan(1);
        const train = step(result, 'train');
        // 5,000 of materials + 11 teas to buy; the held one is consumed but not repurchased
        expect(train.goldDelta).toBeCloseTo(-16_000, 6);
        expect(train.costKnown).toBe(true);
        expect(train.details.teas).toEqual([{ itemHrid: BLESSED, count: 12, held: 1, missing: 11 }]);
        expect(reservationLines(result)).toEqual([{ itemHrid: BLESSED, count: 12 }]);
        expect(step(result, 'fund')?.goldDelta).toBeCloseTo(16_000, 6);
    });

    test('no tea held: the whole bill is outlay; enough held: only the materials are', () => {
        expect(step(plan(0), 'train').goldDelta).toBeCloseTo(-17_000, 6);
        const covered = step(plan(50), 'train');
        expect(covered.goldDelta).toBeCloseTo(-5_000, 6);
        // Never claims more than the climb drinks
        expect(covered.details.teas[0]).toMatchObject({ held: 12, missing: 0 });
    });

    test('a short climb credits a held tea only up to the tea cost it was charged', () => {
        // 0.01 h: 0.12 teas drunk (120 coins of tea) + 50 of materials = 170 cost; one tea held
        const short = rate({ xpPerHour: 100_000, goldPerHour: -17_000 });
        const result = plan(1, [short]);
        const train = step(result, 'train');
        expect(train.timeHours).toBeCloseTo(0.01, 9);
        expect(train.goldDelta).toBeCloseTo(-50, 6);
        expect(train.goldDelta).toBeLessThanOrEqual(0);
        // The reservation still claims the whole tea
        expect(reservationLines(result)).toEqual([{ itemHrid: BLESSED, count: 1 }]);
    });

    test('an unpriced tea still to be bought leaves the cost unknown, not free; a held one does not', () => {
        const unpriced = rate({ teaBill: [{ itemHrid: BLESSED, perHour: 12, unitPrice: null }], goldPerHour: -5_000 });
        const short = step(plan(1, [unpriced]), 'train');
        expect(short.costKnown).toBe(false);
        expect(short.goldDelta).toBeCloseTo(-5_000, 6);
        expect(step(plan(12, [unpriced]), 'train').costKnown).toBe(true);
    });
});

describe('funds needed - the peak running deficit in planned order', () => {
    const train = (id, net, startup, extra = {}) => ({
        id,
        kind: 'train',
        goldDelta: -net,
        costKnown: true,
        done: false,
        prerequisites: [],
        details: { upfrontCost: startup },
        ...extra,
    });
    const buy = (id, cost, prerequisites = []) => ({
        id,
        kind: 'acquire',
        goldDelta: -cost,
        costKnown: true,
        done: false,
        prerequisites,
        details: {},
    });

    test('reusable startup capital before a purchase is not added to it', () => {
        expect(peakFunds([train('t', 0, 100_000), buy('b', 1_000_000)])).toBe(1_000_000);
    });

    test('two training steps release their startups one after another', () => {
        expect(peakFunds([train('a', 0, 100_000), train('b', 0, 200_000), buy('c', 1_000_000)])).toBe(1_000_000);
    });

    test('a net loss stays spent while the startup is handed back', () => {
        expect(peakFunds([train('t', 50_000, 100_000), buy('b', 1_000_000)])).toBe(1_050_000);
    });

    test('a purchase before the training leaves the startup on top of it', () => {
        expect(peakFunds([buy('b', 1_000_000), train('t', 0, 100_000)])).toBe(1_100_000);
    });

    test('no steps, and only finished steps, need nothing', () => {
        expect(peakFunds([])).toBe(0);
        expect(peakFunds([{ ...train('t', 9, 9), done: true }])).toBe(0);
    });

    describe('through a craft-gated equipment plan', () => {
        const cape = '/items/sinister_cape';
        const make = (gold, upfrontCost, goldPerHour = 0) =>
            planGoal(
                { type: 'equipment', itemHrid: cape, enhancementLevel: 0 },
                context({
                    gold,
                    skill: () => ({ level: 69, experience: 69_000 }),
                    acquire: () => ({
                        strategy: 'craft',
                        totalCost: 1_000_000,
                        buyPrice: 5_000_000,
                        requires: [{ skillHrid: '/skills/crafting', level: 70 }],
                    }),
                    xpRates: () => [
                        {
                            label: 'Cook',
                            requiredLevel: 1,
                            xpPerHour: 54_000,
                            xpPerAction: 100,
                            actionTime: 10,
                            totalEfficiency: 0,
                            actionsPerHour: 360,
                            goldPerHour,
                            goldKnown: true,
                            upfrontCost,
                        },
                    ],
                    goldRates: () => [{ label: 'Milking', goldPerHour: 1_000_000 }],
                })
            );

        test('asks for the purchase alone when the startup is released first', () => {
            const plan = make(0, 100_000);
            expect(step(plan, 'fund').details.spend).toBe(1_000_000);
            expect(step(plan, 'fund').goldDelta).toBe(1_000_000);
            expect(step(plan, 'fund').timeHours).toBeCloseTo(1, 6);
        });

        test('a plan the character can already afford has no funding step', () => {
            expect(step(make(1_000_000, 100_000), 'fund')).toBeUndefined();
        });
    });
});

describe('a skill target - level efficiency below the effective requirement', () => {
    const cooking = '/skills/cooking';
    // Level 82 with a +3 skill tea is effective level 85; requirement 80 + Artisan 5.5 is 85.5. The start
    // check truncates the Action Level bonus (85 >= 85) but level efficiency does not, so the first half
    // level of the climb buys no efficiency.
    const rate = (extra = {}) => ({
        label: 'Cook Stew',
        requiredLevel: 80,
        xpPerHour: 1000,
        xpPerAction: 5,
        actionTime: 10,
        totalEfficiency: 50,
        goldPerHour: 0,
        goldKnown: true,
        teaSkillLevelBonus: 3,
        actionLevelBonus: 5.5,
        ...extra,
    });
    const hoursFor = (rateFields) =>
        step(
            planGoal(
                { type: 'skill', skillHrid: cooking, targetLevel: 90 },
                context({ skill: () => ({ level: 82, experience: 82_000 }), xpRates: () => [rate(rateFields)] })
            ),
            'train'
        ).timeHours;
    const direct = (deficit) =>
        calculateMultiLevelProgress(82, 82_000, 90, 50, 10, 5, LEVEL_TABLE, deficit).timeNeeded / 3600;

    test('the climb owes the deficit before level efficiency starts', () => {
        expect(hoursFor({})).toBeCloseTo(direct(0.5), 9);
        expect(hoursFor({})).toBeGreaterThan(direct(0));
    });

    test('a skill-level tea that closes the gap owes nothing', () => {
        expect(hoursFor({ teaSkillLevelBonus: 4 })).toBeCloseTo(direct(0), 9);
    });

    test('no tea bonuses is the plain climb', () => {
        expect(hoursFor({ teaSkillLevelBonus: 0, actionLevelBonus: 0 })).toBeCloseTo(direct(0), 9);
    });
});

test('missing craft availability is warned without inventing a level-zero training prerequisite', () => {
    const plan = planGoal(
        { type: 'equipment', itemHrid: '/items/sinister_cape', enhancementLevel: 0 },
        context({
            gold: 10000,
            acquire: () => ({ strategy: 'craft', totalCost: 100, requires: [], eligibility: { status: 'unknown' } }),
        })
    );
    expect(plan.warnings.some((warning) => warning.includes('Craft availability') && warning.includes('unknown'))).toBe(
        true
    );
    expect(plan.steps.some((row) => row.kind === 'train')).toBe(false);
});

describe('a goal saved under a belt’s old hrid', () => {
    test('is planned under the name the game lists now, and the goal keeps its own hrid', () => {
        const asked = [];
        const goal = { type: 'equipment', itemHrid: '/items/large_talisman_belt', enhancementLevel: 3 };
        const plan = planGoal(
            goal,
            context({
                liveItemHrid: (hrid) => (hrid === '/items/large_talisman_belt' ? '/items/orions_belt' : hrid),
                ownedEnhancementLevel: (hrid) => {
                    asked.push(hrid);
                    return hrid === '/items/orions_belt' ? 5 : -1;
                },
            })
        );
        expect(asked).toEqual(['/items/orions_belt']);
        expect(step(plan, 'own').done).toBe(true);
        expect(goal.itemHrid).toBe('/items/large_talisman_belt');
    });
});

describe('a house material counted at vendor price', () => {
    test('the materials step is marked and the material named', () => {
        const plan = planGoal(
            { id: 'h', type: 'house', roomHrid: '/house_rooms/workshop', targetLevel: 2 },
            context({
                houseLevel: () => 1,
                houseCost: () => ({
                    coins: 0,
                    totalValue: 50,
                    materials: [
                        {
                            itemHrid: '/items/goo',
                            name: 'Goo',
                            count: 10,
                            marketPrice: 5,
                            totalValue: 50,
                            vendorPriced: true,
                        },
                    ],
                }),
            })
        );

        expect(plan.steps.find((entry) => entry.id === 'materials').description).toContain('≥ ');
        expect(plan.warnings.some((warning) => warning.includes('No market price for Goo'))).toBe(true);
        expect(plan.totals.costFloor).toBe(true);
    });
});
