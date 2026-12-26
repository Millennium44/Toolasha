/**
 * Goals that climb the same skill, room or item start from the same place, so the work they share is claimed once
 * from coins, held stock and earning methods, while each goal's own plan stays what that goal needs by itself.
 */
import { describe, expect, test } from 'vitest';
import { ledgerViewFor, planGoal, planGoals, reservationClaims, reservationLines } from './goal-planner.js';

const COOK = '/skills/cooking';
const LOG = '/items/log';
const CAPE = '/items/cape';
const HAT = '/items/hat';

/** 1 coin lost per XP at a flat 1,000 XP an hour, so level N costs 1,000 coins and an hour a level */
const climb = { label: 'Cook', requiredLevel: 1, xpPerHour: 1000, xpPerAction: 1, flatRate: true, goldPerHour: -1000 };

const context = (overrides = {}) => ({
    now: 1,
    gold: 0,
    levelExperienceTable: Array.from({ length: 201 }, (_, level) => level * 1000),
    itemName: (hrid) => hrid.split('/').pop(),
    skillName: () => 'Cooking',
    houseRoomName: (hrid) => hrid.split('/').pop(),
    skill: () => ({ level: 80, experience: 80_000 }),
    owned: () => 0,
    ownedEnhancementLevel: () => -1,
    houseLevel: () => 3,
    goldRates: () => [{ label: 'Milk', goldPerHour: 1000 }],
    xpRates: () => [climb],
    acquire: () => ({ strategy: 'buy', totalCost: 5000, buyPrice: 5000, requires: [] }),
    enhance: ({ targetLevel, startLevel }) => ({
        totalCost: (targetLevel - startLevel) * 1000,
        baseCost: 0,
        attempts: 1,
        totalTimeSeconds: (targetLevel - startLevel) * 3600,
        materialBill: [],
    }),
    // 1,000 coins and 100 logs a level
    houseCost: (_room, from, to) => ({
        coins: (to - from) * 1000,
        materials: [{ itemHrid: LOG, count: (to - from) * 100, marketPrice: 1, totalValue: (to - from) * 100 }],
    }),
    ...overrides,
});
const cooking = (targetLevel) => ({ id: `cook-${targetLevel}`, type: 'skill', skillHrid: COOK, targetLevel });
const gym = (targetLevel, room = 'gym') => ({
    id: `${room}-${targetLevel}`,
    type: 'house',
    roomHrid: `/house_rooms/${room}`,
    targetLevel,
});
const own = (itemHrid, enhancementLevel = 0) => ({
    id: `${itemHrid}+${enhancementLevel}`,
    type: 'equipment',
    itemHrid,
    enhancementLevel,
});
const fund = (plan) => plan.steps.find((step) => step.id === 'fund')?.goldDelta ?? 0;
const step = (plan, id) => plan.steps.find((entry) => entry.id === id);
const notes = (plan, id) => (step(plan, id).details.ledgerNotes || []).join(' ');

describe.each([
    // [label, near goal, far goal, coins the far goal needs]
    ['a skill', cooking(90), cooking(100), 20_000],
    ['a house room', gym(5), gym(8), 5_500],
    ['an item', own(CAPE, 5), own(CAPE, 10), 15_000],
])('two goals on %s', (_label, near, far, need) => {
    const held = { gold: need + 5000 };

    test.each([
        ['nearer first', [near, far]],
        ['further first', [far, near]],
        ['three, one listed twice', [near, far, { ...near, id: 'again' }]],
    ])('leave the goal below what is really left (%s)', (_order, pair) => {
        const plans = planGoals([...pair, own(HAT)], context(held));
        // The furthest goal and the hat are exactly what is held
        expect(plans.map(fund)).toEqual(plans.map(() => 0));
        const [hat] = planGoals([...pair, own(HAT)], context({ gold: need + 4000 })).slice(-1);
        expect(fund(hat)).toBe(1000);
    });

    test('each says what it needs by itself', () => {
        for (const gold of [0, need - 1000, need]) {
            const alone = [near, far].map((goal) => planGoal(goal, context({ gold })));
            const together = planGoals([near, far], context({ gold }));
            expect(together.map((plan) => plan.totals)).toMatchObject(
                alone.map(({ totals: { goldEarn, goldSpend, timeHours } }) => ({ goldEarn, goldSpend, timeHours }))
            );
        }
    });

    test('a goal between them in the list keeps what it was given', () => {
        const [first, hat, last] = planGoals([near, own(HAT), far], context({ gold: need }));
        // need + 5000 wanted, need held: the hat had what the first goal left, and 5,000 is short in all
        expect(fund(first)).toBe(0);
        expect(fund(hat) + fund(last)).toBe(5000);
    });
});

describe('what the later goal says', () => {
    test('names the shared part, or that all of it is shared', () => {
        const [near, far] = planGoals([cooking(90), cooking(100)], context());
        expect(notes(near, 'train')).toBe('');
        expect(notes(far, 'train')).toBe(
            "Includes the work for 'Cooking 90' (10h 00m 00s, 10.0K coins spent), which is needed only once"
        );
        const [, contained] = planGoals([gym(8), gym(5)], context());
        expect(notes(contained, 'build')).toBe("All of this is part of 'gym 8' and is needed only once");
    });

    test('says nothing about a goal already reached, or a different skill, room or item', () => {
        const plans = planGoals([cooking(80), cooking(90), gym(5), gym(5, 'forge'), own(CAPE)], context());
        for (const plan of plans) {
            for (const { kind, details } of plan.steps) {
                if (kind !== 'earn') expect(details.ledgerNotes).toBeUndefined();
            }
        }
    });

    test('leaves coins out where the shared part has no known cost', () => {
        const unpriced = { ...climb, goldPerHour: null, goldKnown: false };
        const [, far] = planGoals([cooking(90), cooking(100)], context({ xpRates: () => [unpriced] }));
        expect(notes(far, 'train')).toContain('(10h 00m 00s), which');
        // The gap is its own, so it is not blamed on the goal above
        expect(far.totals.fundingBoundBecause).toEqual([]);
    });
});

describe('training inside an item goal', () => {
    const craft = (level) => () => ({
        strategy: 'craft',
        totalCost: 5000,
        requires: [{ skillHrid: COOK, level }],
    });

    test.each([
        ['covered by the skill goal above', 100, 90, 20_000],
        ['further than the skill goal above', 90, 100, 20_000],
    ])('is not paid for twice when it is %s', (_label, skillGoal, needed, training) => {
        const goals = [cooking(skillGoal), own(CAPE), own(HAT)];
        const acquire = (hrid) => (hrid === CAPE ? craft(needed)() : { strategy: 'buy', totalCost: 3000 });
        const total = training + 5000 + 3000;
        expect(planGoals(goals, context({ gold: total, acquire })).map(fund)).toEqual([0, 0, 0]);
        // One coin short is one coin short, wherever it shows
        const short = planGoals(goals, context({ gold: total - 1, acquire })).map(fund);
        expect(short.reduce((sum, coins) => sum + coins, 0)).toBe(1);
    });

    test('and is shared by a skill goal listed below the item', () => {
        const goals = [own(CAPE), cooking(100), own(HAT)];
        const acquire = (hrid) => (hrid === CAPE ? craft(90)() : { strategy: 'buy', totalCost: 3000 });
        const plans = planGoals(goals, context({ gold: 28_000, acquire }));
        expect(plans.map(fund)).toEqual([0, 0, 0]);
        expect(notes(plans[1], 'train')).toContain("Includes the work for 'Own cape'");
    });
});

describe('held stock and one-off sales', () => {
    test('logs held for one room level count for the higher goal on that room, and only once below it', () => {
        const owned = () => 700;
        const plans = planGoals([gym(5), gym(8), gym(5, 'forge')], context({ owned }));
        expect(plans.map((plan) => step(plan, 'materials').done)).toEqual([true, true, true]);
        const one = planGoals([gym(5), gym(8), gym(5, 'forge')], context({ owned: () => 699 }));
        expect(step(one[2], 'materials').details.materials[0].missing).toBe(1);
    });

    test('a held copy is kept back from alchemy once for two goals on it, and the stack sold for them once', () => {
        const decompose = {
            label: 'Decompose cape',
            kind: 'alchemy',
            itemHrid: CAPE,
            goldPerHour: 1e9,
            sustainable: { gold: 30_000, goldPerUnit: 10_000, units: 3, source: 'inventory' },
        };
        const base = {
            goldRates: () => [decompose, { label: 'Milk', goldPerHour: 1000 }],
            owned: () => 3,
            ownedEnhancementLevel: (hrid) => (hrid === CAPE ? 0 : -1),
        };
        // +5 costs 5,000 (half a cape) and +10 10,000 (one); one is enhanced, so one is left for the hat's 5,000
        const plans = planGoals([own(CAPE, 5), own(CAPE, 10), own(HAT)], context(base));
        const legs = plans.map((plan) => step(plan, 'fund').details.legs.map((leg) => [leg.rate.label, leg.gold]));
        expect(legs).toEqual([[['Decompose cape', 5000]], [['Decompose cape', 10_000]], [['Decompose cape', 5000]]]);
        expect(step(plans[2], 'fund').details.ledgerNotes.join(' ')).toContain("spent by 'Own cape +10' — 20.0K");
    });

    test('the leveling route of the higher goal may use what the lower one holds', () => {
        const goals = [cooking(90), own(HAT), cooking(100)];
        const planning = context({ gold: 30_000 });
        const plans = planGoals(goals, planning);
        expect(ledgerViewFor(goals, plans, planning, 'cook-100').gold).toBe(25_000);
    });
});

describe('with inventory reservations on', () => {
    test('two goals on one room claim their logs once between them', () => {
        const plans = planGoals([gym(5), gym(8), gym(5, 'forge')], context());
        expect(plans.map(reservationLines).map(([line]) => line.count)).toEqual([200, 500, 200]);
        expect(reservationClaims(plans).map(({ lines }) => lines.map((line) => line.count))).toEqual([
            [],
            [500],
            [200],
        ]);
    });

    test('the furthest goal without a readable bill does not drop the claim of the one below it', () => {
        const houseCost = (room, from, to) => (to === 8 ? null : context().houseCost(room, from, to));
        const plans = planGoals([gym(5), gym(8)], context({ houseCost }));
        expect(reservationClaims(plans).map(({ lines }) => lines.length)).toEqual([1, 0]);
    });

    test('and each still finds the logs the other claimed, while other goals do not', () => {
        const asked = [];
        const planning = context({
            reservationsOn: () => true,
            owned: (_hrid, goalId, sharers) => {
                asked.push([goalId, sharers]);
                return 700;
            },
        });
        planGoals([gym(5), gym(8), gym(5, 'forge')], planning);
        const by = Object.fromEntries(asked);
        expect(by).toEqual({ 'gym-5': ['gym-8'], 'gym-8': ['gym-5'], 'forge-5': [] });
    });
});
