/**
 * The drink timer's queue time for enhancing rows: the real action-time engine, reached through the
 * bundle bridge. Enhancing turns a level advantage into speed, never into efficiency.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ currentActions: [], actions: {}, items: {}, characterData: null, inventory: [] }));

vi.mock('../core/data-manager.js', () => ({
    default: {
        get characterData() {
            return game.characterData;
        },
        getInitClientData: () => ({ itemDetailMap: game.items }),
        getActionDetails: (hrid) => game.actions[hrid] ?? null,
        getItemDetails: (hrid) => game.items[hrid] ?? null,
        getCurrentActions: () => game.currentActions,
        getEquipment: () => new Map(),
        getSkills: () => [{ skillHrid: '/skills/woodcutting', level: 100 }],
        getElapsedSecondsInCurrentUnit: () => 0,
        getInventory: () => game.inventory,
        getActionDrinkSlots: () => [],
        getAchievementBuffFlatBoost: () => 0,
        getAchievementBuffRatioBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        on: () => () => {},
    },
}));
vi.mock('./action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map(), drinks: [] }),
    resolveLoadoutContext: () => ({ equipment: new Map(), drinks: [] }),
}));
vi.mock('./action-calculator.js', () => ({ calculateActionStats: () => ({ actionTime: 10, totalEfficiency: 0 }) }));
vi.mock('./enhancement-config.js', () => ({
    getEnhancingParams: () => ({
        enhancingLevel: 100,
        houseLevel: 0,
        toolBonus: 0,
        speedBonus: 0,
        guzzlingBonus: 1,
        blessedTeaBonus: 0,
        teas: {},
        conservation: 0,
        paramsSource: 'auto',
        manualOverrides: [],
    }),
    describeParamsSource: () => null,
}));

const { default: actionTimeDisplay } = await import('../features/actions/action-time-display.js');
const { calculateQueueTimeSeconds } = await import('./drink-calculator.js');

const ENHANCING = '/action_types/enhancing';
const ENHANCE = '/actions/enhancing/enhance';
const CUT = '/actions/woodcutting/tree';

/**
 * A counted enhancing row `target` levels short of done. A mirrored one takes exactly that many attempts, from +2, the
 * lowest level the game starts a mirror at (from +0 it never runs); any other starts at +0
 */
function row(itemLevel, { maxCount = 1000, target = 5, mirror = true, id = 1 } = {}) {
    const from = mirror ? 2 : 0;
    game.items[`/items/sword_${itemLevel}`] = { itemLevel, name: 'Sword' };
    return {
        id,
        ordinal: id,
        actionHrid: ENHANCE,
        primaryItemHash: `1::/item_locations/inventory::/items/sword_${itemLevel}::${from}`,
        secondaryItemHash: mirror ? '1::/item_locations/inventory::/items/philosophers_mirror::0' : '',
        enhancingMaxLevel: from + target,
        hasMaxCount: true,
        maxCount,
        currentCount: 0,
    };
}

const cut = { id: 9, ordinal: 9, actionHrid: CUT, hasMaxCount: true, maxCount: 7, currentCount: 0 };

beforeEach(() => {
    game.inventory = [];
    game.items = {};
    game.actions = {
        [ENHANCE]: { type: ENHANCING, baseTimeCost: 12e9 },
        [CUT]: { type: '/action_types/woodcutting', baseTimeCost: 10e9 },
    };
    game.characterData = { characterSkills: [{ skillHrid: '/skills/enhancing', level: 100 }] };
    globalThis.window = { Toolasha: { Actions: { actionTimeDisplay } } };
});

afterEach(() => {
    delete globalThis.window;
});

describe('calculateQueueTimeSeconds, enhancing', () => {
    test.each([
        ['far below the player', 1, 12 / 1.99],
        ['equal to the player', 100, 12],
        ['above the player', 150, 12],
    ])('item level %s is timed with the level speed bonus', (_name, itemLevel, perAction) => {
        game.currentActions = [row(itemLevel)];
        expect(calculateQueueTimeSeconds(ENHANCING)).toBeCloseTo(5 * perAction, 6);
    });

    test('enhancing tea and community speed count', () => {
        game.characterData.consumableActionTypeBuffsMap = {
            [ENHANCING]: [{ typeHrid: '/buff_types/enhancing_level', flatBoost: 8 }],
        };
        game.characterData.communityActionTypeBuffsMap = {
            [ENHANCING]: [{ typeHrid: '/buff_types/action_speed', flatBoost: 0.2 }],
        };
        game.currentActions = [row(100)];
        expect(calculateQueueTimeSeconds(ENHANCING)).toBeCloseTo((5 * 12) / 1.28, 6);
    });

    test('only the expected attempts are timed, not the whole count', () => {
        game.currentActions = [row(100, { mirror: false, target: 1, maxCount: 1000 })];
        const seconds = calculateQueueTimeSeconds(ENHANCING);
        expect(seconds).toBeGreaterThan(0);
        expect(seconds).toBeLessThan(10 * 12);
    });

    test('a count below the expected attempts bounds the row', () => {
        game.currentActions = [row(100, { maxCount: 2 })];
        expect(calculateQueueTimeSeconds(ENHANCING)).toBeCloseTo(24, 6);
    });

    test('an endless row is skipped, and each skill only counts its own rows', () => {
        game.currentActions = [
            row(100),
            cut,
            { ...row(100, { id: 2 }), hasMaxCount: false, maxCount: 0 },
            row(100, { id: 3 }),
        ];
        expect(calculateQueueTimeSeconds(ENHANCING)).toBeCloseTo(120, 6);
        expect(calculateQueueTimeSeconds('/action_types/woodcutting')).toBeCloseTo(70, 6);
    });

    test('a row carrying a loadout id is timed, running or queued behind', () => {
        game.currentActions = [
            { ...row(100), characterLoadoutID: 0 },
            { ...row(100, { id: 2 }), characterLoadoutID: 900401 },
        ];
        // The queued row on another loadout is timed from that loadout's detected speed (none here)
        expect(calculateQueueTimeSeconds(ENHANCING)).toBeCloseTo(120, 6);
    });

    test('a row already at its target adds nothing', () => {
        game.currentActions = [row(100, { target: 0 })];
        expect(calculateQueueTimeSeconds(ENHANCING)).toBe(0);
    });

    test('without the engine an enhancing row claims nothing, and other skills are unchanged', () => {
        game.currentActions = [row(100), cut];
        for (const root of [null, {}, { Actions: {} }, { Actions: { actionTimeDisplay: {} } }]) {
            globalThis.window = { Toolasha: root };
            expect(calculateQueueTimeSeconds(ENHANCING)).toBe(0);
            expect(calculateQueueTimeSeconds('/action_types/woodcutting')).toBeCloseTo(70, 6);
        }
    });
});

describe('calculateQueueTimeSeconds with the inventory loaded', () => {
    const PLANK = '/actions/crafting/plank';
    const CRAFTING = '/action_types/crafting';
    const plank = (id, maxCount) => ({
        id,
        ordinal: id,
        actionHrid: PLANK,
        hasMaxCount: maxCount > 0,
        maxCount,
        currentCount: 0,
    });
    const logs = (count) => ({
        itemHrid: '/items/log',
        count,
        enhancementLevel: 0,
        itemLocationHrid: '/item_locations/inventory',
    });

    beforeEach(() => {
        game.actions[PLANK] = {
            type: CRAFTING,
            hrid: PLANK,
            inputItems: [{ itemHrid: '/items/log', count: 2 }],
            outputItems: [{ itemHrid: '/items/plank', count: 1 }],
        };
        game.inventory = [logs(100)];
    });

    test('a counted row stops at the materials the rows ahead leave', () => {
        // Logs for 50: 30, then 20 of the 500 asked for, whatever order the list is in
        game.currentActions = [plank(2, 500), plank(1, 30)];
        expect(calculateQueueTimeSeconds(CRAFTING)).toBeCloseTo(500, 6);
    });

    test('an unlimited row counts until its materials run out, and the next skill follows it', () => {
        game.currentActions = [plank(1, 0), cut];
        expect(calculateQueueTimeSeconds(CRAFTING)).toBeCloseTo(500, 6);
        expect(calculateQueueTimeSeconds('/action_types/woodcutting')).toBeCloseTo(70, 6);
    });

    const held = (itemHrid, count, enhancementLevel = 0) => ({
        itemHrid,
        count,
        enhancementLevel,
        itemLocationHrid: '/item_locations/inventory',
    });

    test('a mirrored enhancing row takes a step for each copy a level lower', () => {
        game.currentActions = [row(100)];
        const copies = [1, 2, 3, 4, 5].map((level) => held('/items/sword_100', level === 2 ? 2 : 1, level));
        game.inventory = [held('/items/philosophers_mirror', 9), ...copies];
        expect(calculateQueueTimeSeconds(ENHANCING)).toBeCloseTo(5 * 12, 6);

        // No +3 copy for the step from +4
        game.inventory = game.inventory.filter((item) => item.enhancementLevel !== 3);
        expect(calculateQueueTimeSeconds(ENHANCING)).toBeCloseTo(2 * 12, 6);
    });

    test('an enhancing row stops at the materials it has, and one whose cost is unknown is not taken as paid for by none', () => {
        const sword = row(100, { mirror: false });
        game.currentActions = [sword];
        game.inventory = [held('/items/sword_100', 1), held('/items/ore', 20)];
        const unknownCost = calculateQueueTimeSeconds(ENHANCING);

        // Ore for two attempts
        game.items['/items/sword_100'].enhancementCosts = [{ itemHrid: '/items/ore', count: 10 }];
        expect(calculateQueueTimeSeconds(ENHANCING)).toBeCloseTo(2 * 12, 6);
        game.inventory[1].count = 1_000_000;
        expect(calculateQueueTimeSeconds(ENHANCING)).toBeCloseTo(unknownCost, 6);
        expect(unknownCost).toBeGreaterThan(5 * 12);

        // An item the game data does not have, and an inventory that has not arrived
        delete game.items['/items/sword_100'];
        expect(calculateQueueTimeSeconds(ENHANCING)).toBeGreaterThan(0);
        game.items['/items/sword_100'] = { itemLevel: 100, enhancementCosts: [{ itemHrid: '/items/ore', count: 10 }] };
        game.inventory = null;
        expect(calculateQueueTimeSeconds(ENHANCING)).toBeCloseTo(unknownCost, 6);
    });

    test('a mirror on a +0 item never runs, so it adds nothing', () => {
        const never = { ...row(100), primaryItemHash: '1::/item_locations/inventory::/items/sword_100::0' };
        game.currentActions = [never, { ...plank(2, 10) }];
        expect(calculateQueueTimeSeconds(ENHANCING)).toBe(0);
        expect(calculateQueueTimeSeconds(CRAFTING)).toBeCloseTo(100, 6);
    });

    test('nothing behind an endless row counts', () => {
        game.currentActions = [
            plank(1, 10),
            { ...cut, id: 2, ordinal: 2, hasMaxCount: false, maxCount: 0 },
            plank(3, 10),
        ];
        expect(calculateQueueTimeSeconds(CRAFTING)).toBeCloseTo(100, 6);
    });

    test('a counted fight ahead is passed over, and a queue of nothing else is zero', () => {
        game.actions['/actions/combat/fly'] = { type: '/action_types/combat' };
        const fight = { id: 1, ordinal: 1, actionHrid: '/actions/combat/fly', hasMaxCount: true, maxCount: 9 };
        game.currentActions = [fight, plank(2, 10)];
        expect(calculateQueueTimeSeconds(CRAFTING)).toBeCloseTo(100, 6);
        expect(calculateQueueTimeSeconds(ENHANCING)).toBe(0);
    });
});
