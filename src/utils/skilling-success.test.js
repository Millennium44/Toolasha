import { describe, test, expect, afterEach, vi } from 'vitest';
import { skillingChallengeBaseRate, challengeSuccessFromTotals } from './skilling-success.js';
import { parseEquipmentChallengeSuccess } from './equipment-parser.js';
import { attachTalismanBonuses } from './talisman-bonuses.js';

const onTest = () => vi.stubGlobal('location', { hostname: 'test.milkywayidle.com' });
const onLive = () => vi.stubGlobal('location', { hostname: 'www.milkywayidle.com' });

afterEach(() => vi.unstubAllGlobals());

// Artificer Cape as the game sends it: 2% in each of three crafting skills
const ITEMS = {
    '/items/artificer_cape': {
        equipmentDetail: {
            type: '/equipment_types/back',
            noncombatStats: {
                cheesesmithingChallengeSuccess: 0.02,
                craftingChallengeSuccess: 0.02,
                tailoringChallengeSuccess: 0.02,
            },
        },
    },
    '/items/skilling_top': {
        equipmentDetail: { type: '/equipment_types/body', noncombatStats: { skillingChallengeSuccess: 0.05 } },
    },
};
const wear = (...pairs) => new Map(pairs);

describe('the skilling success base factor', () => {
    test('is 0.7 on the test server and 0.8 on live', () => {
        onTest();
        expect(skillingChallengeBaseRate()).toBe(0.7);
        onLive();
        expect(skillingChallengeBaseRate()).toBe(0.8);
    });
});

describe('parseEquipmentChallengeSuccess', () => {
    const cape = (level) => ['/item_locations/back', { itemHrid: '/items/artificer_cape', enhancementLevel: level }];

    test('counts the skill-specific stat for its own skill only', () => {
        onTest();
        const gear = wear(cape(0));
        expect(parseEquipmentChallengeSuccess(gear, '/action_types/crafting', ITEMS)).toBeCloseTo(0.02, 10);
        expect(parseEquipmentChallengeSuccess(gear, '/action_types/milking', ITEMS)).toBe(0);
    });

    test('adds the all-skills stat to the skill-specific one', () => {
        onTest();
        const gear = wear(cape(0), ['/item_locations/body', { itemHrid: '/items/skilling_top', enhancementLevel: 0 }]);
        expect(parseEquipmentChallengeSuccess(gear, '/action_types/tailoring', ITEMS)).toBeCloseTo(0.07, 10);
        expect(parseEquipmentChallengeSuccess(gear, '/action_types/milking', ITEMS)).toBeCloseTo(0.05, 10);
    });

    test('scales with enhancement like the other noncombat stats', () => {
        onTest();
        const plain = parseEquipmentChallengeSuccess(wear(cape(0)), '/action_types/crafting', ITEMS);
        const enhanced = parseEquipmentChallengeSuccess(wear(cape(10)), '/action_types/crafting', ITEMS);
        expect(enhanced).toBeGreaterThan(plain);
    });

    test('adds slotted talisman lines', () => {
        onTest();
        const gear = attachTalismanBonuses(wear(cape(0)), {
            noncombat: { craftingChallengeSuccess: 0.01, skillingChallengeSuccess: 0.005 },
            buffs: {},
            combat: {},
        });
        expect(parseEquipmentChallengeSuccess(gear, '/action_types/crafting', ITEMS)).toBeCloseTo(0.035, 10);
    });

    test('is zero on live even for gear that carries the stat', () => {
        onLive();
        const gear = wear(cape(0), ['/item_locations/body', { itemHrid: '/items/skilling_top', enhancementLevel: 0 }]);
        expect(parseEquipmentChallengeSuccess(gear, '/action_types/crafting', ITEMS)).toBe(0);
    });
});

describe('challengeSuccessFromTotals', () => {
    const totals = { cheesesmithingChallengeSuccess: 0.02, skillingChallengeSuccess: 0.05, milkingSuccess: 0.1 };

    test('sums the skill and all-skills stats on the test server', () => {
        onTest();
        expect(challengeSuccessFromTotals(totals, 'cheesesmithing')).toBeCloseTo(0.07, 10);
        expect(challengeSuccessFromTotals(totals, 'milking')).toBeCloseTo(0.05, 10);
        expect(challengeSuccessFromTotals(null, 'milking')).toBe(0);
    });

    test('is zero on live', () => {
        onLive();
        expect(challengeSuccessFromTotals(totals, 'cheesesmithing')).toBe(0);
    });
});
