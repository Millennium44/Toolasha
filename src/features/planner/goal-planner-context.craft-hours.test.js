/** @vitest-environment happy-dom */

/** The hours of a goal's "craft it" step: the character's speed and efficiency, over every step the plan crafts. */

import { beforeEach, describe, expect, test } from 'vitest';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import { buildPlannerContext } from './goal-planner-context.js';
import { planGoal } from './goal-planner.js';

const HOOD = '/items/hood';
const CAP = '/items/cap';
const LEATHER = '/items/leather';
const HIDE = '/items/hide';
const NEEDLE = '/items/needle';

const recipe = (name, seconds, inputs, upgradeItemHrid, output) => ({
    hrid: `/actions/tailoring/${name}`,
    name,
    type: '/action_types/tailoring',
    baseTimeCost: seconds * 1e9,
    levelRequirement: { skillHrid: '/skills/tailoring', level: 1 },
    experienceGain: { skillHrid: '/skills/tailoring', value: 1 },
    inputItems: inputs,
    upgradeItemHrid,
    outputItems: [{ itemHrid: output, count: 1 }],
});

function wear(noncombatStats) {
    dataManager.initClientData.itemDetailMap[NEEDLE].equipmentDetail.noncombatStats = noncombatStats;
    dataManager.characterEquipment = new Map([
        [
            '/item_locations/tailoring_tool',
            { itemHrid: NEEDLE, enhancementLevel: 0, count: 1, itemLocationHrid: '/item_locations/tailoring_tool' },
        ],
    ]);
}
async function craftStep() {
    const context = await buildPlannerContext({ measureRates: false });
    const plan = planGoal({ id: 'g', type: 'equipment', itemHrid: HOOD, enhancementLevel: 0 }, context);
    return plan.steps.find((step) => step.id === 'base');
}

beforeEach(() => {
    const items = [HOOD, CAP, LEATHER, HIDE, NEEDLE].map((hrid) => [
        hrid,
        { hrid, name: hrid.split('/').pop(), itemLevel: 1, sellPrice: 1, isTradable: true },
    ]);
    const recipes = [
        recipe('leather', 8, [{ itemHrid: HIDE, count: 2 }], null, LEATHER),
        recipe('cap', 20, [{ itemHrid: LEATHER, count: 10 }], null, CAP),
        recipe('hood', 30, [{ itemHrid: LEATHER, count: 30 }], CAP, HOOD),
    ];
    dataManager.initClientData = {
        itemDetailMap: Object.fromEntries(items),
        actionDetailMap: Object.fromEntries(recipes.map((action) => [action.hrid, action])),
        houseRoomDetailMap: {},
        communityBuffTypeDetailMap: {},
        shopItemDetailMap: {},
        enhancementLevelTotalBonusMultiplierTable: [0],
        levelExperienceTable: [0, 0, 100],
    };
    dataManager.initClientData.itemDetailMap[NEEDLE].equipmentDetail = {
        type: '/equipment_types/tailoring_tool',
        noncombatStats: {},
        noncombatEnhancementBonuses: {},
    };
    dataManager.characterSkills = [{ skillHrid: '/skills/tailoring', level: 1 }];
    dataManager.characterEquipment = new Map();
    dataManager.characterHouseRooms = new Map();
    dataManager.characterItems = [];
    dataManager.characterActions = [];
    dataManager.actionTypeDrinkSlotsMap = new Map();
    dataManager.characterData = {};
    marketAPI.marketData = Object.fromEntries(
        Object.entries({ [HIDE]: 10, [LEATHER]: 100, [CAP]: 5_000, [HOOD]: 90_000 }).map(([hrid, price]) => [
            hrid,
            { 0: { a: price, b: price, p: price, v: 10 } },
        ])
    );
    marketAPI.lastFetchTimestamp = Date.now();
    marketAPI.priceVersion++;
});

describe('the hours of a craft step', () => {
    test('cover the materials the plan crafts, not only the item and its upgrade item', async () => {
        const step = await craftStep();
        expect(step.description).toMatch(/^Craft/);
        // 40 leather at 8 s, the cap, the hood
        expect(step.timeHours * 3600).toBeCloseTo(40 * 8 + 20 + 30, 6);
    });

    test('are shortened by speed and efficiency, a single craft by speed alone', async () => {
        wear({ tailoringSpeed: 1, tailoringEfficiency: 0.25 });
        const step = await craftStep();
        expect(step.timeHours * 3600).toBeCloseTo((30 * 4) / 1.25 + (10 * 4) / 1.25 + 10 + 15, 6);
    });

    test('are nothing when buying is cheaper', async () => {
        marketAPI.marketData[HOOD][0] = { a: 50, b: 50, p: 50, v: 10 };
        marketAPI.priceVersion++;
        expect((await craftStep()).timeHours).toBe(0);
    });
});
