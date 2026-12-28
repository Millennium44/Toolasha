/**
 * `describeCrafts` resolves each skill's gear and teas once per call. Old against new in one process: `describeCraft`
 * resolves per ask (as `describeCrafts` did), so mapping it over the list with one memo is the previous behaviour.
 * The planner, action context and loadout store are real; only the game's data, prices and settings are made up.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    data: null,
    items: [],
    equipment: new Map(),
    drinks: {},
    actions: [],
    prices: {},
}));

vi.mock('../../core/data-manager.js', () => {
    const fixed = {
        get characterItems() {
            return game.items;
        },
        getInventory: () => game.items.slice(),
        getEquipment: () => game.equipment,
        getInitClientData: () => game.data,
        getItemDetails: (hrid) => game.data.itemDetailMap[hrid],
        getActionDetails: (hrid) => game.data.actionDetailMap[hrid],
        getCurrentActions: () => game.actions,
        getSkills: () => SKILLS.map((s) => ({ skillHrid: `/skills/${s}`, level: 40 })),
        getActionDrinkSlots: (type) => game.drinks[type] || [],
        getHouseRooms: () => new Map(),
        getSlottedTalismans: () => [],
        getCharacterTalismans: () => [],
        on: () => {},
        off: () => {},
    };
    // Every other reader of the character answers "nothing"
    const rest = (name) => {
        if (name.startsWith('is')) return () => false;
        if (name.startsWith('get')) return () => (/Buffs$/.test(name) ? [] : 0);
        return undefined;
    };
    return { default: new Proxy(fixed, { get: (t, p) => (p in t ? Reflect.get(t, p) : rest(String(p))) }) };
});
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'loadoutSnapshot',
        getSettingValue: (_key, fallback) => fallback,
        isFeatureEnabled: () => false,
        onSettingChange: () => {},
        offSettingChange: () => {},
        onAnySettingChange: () => () => {},
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => game.prices[hrid] ?? null,
}));

const SKILLS = ['cheesesmithing', 'crafting', 'tailoring'];

const loadoutStore = (await import('../combat/loadout-snapshot.js')).default;
const { describeCraft, describeCrafts } = await import('./craft-arbitrage-adapter.js');
const { resolveActionContext, withActionContext, withSharedActionContexts } =
    await import('../../utils/action-context.js');

const BAG = '/item_locations/inventory';
const BODY = '/item_locations/body';
const TEA = '/items/artisan_tea';

/** Drinks nothing may add to or reorder, and gear nothing may edit */
const sealed = (map) => {
    for (const name of ['set', 'delete', 'clear']) {
        map[name] = () => {
            throw new Error(`a shared gear map was mutated (${name})`);
        };
    }
    return map;
};

const apron = (skill) => `/items/${skill}_apron`;

function build() {
    const items = {
        '/items/coin': { name: 'Coin' },
        '/items/milk': { name: 'Milk', isTradable: true },
        [TEA]: {
            name: 'Artisan Tea',
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1, ratioBoost: 0 }] },
        },
    };
    const actions = {};
    game.prices = { '/items/milk': 10 };
    for (const skill of SKILLS) {
        items[apron(skill)] = {
            name: `${skill} apron`,
            equipmentDetail: {
                type: '/equipment_types/body',
                noncombatStats: { [`${skill}Efficiency`]: 0.1 },
                noncombatEnhancementBonuses: { [`${skill}Efficiency`]: 0.01 },
            },
        };
        for (let i = 0; i < 6; i++) {
            const hrid = `/items/${skill}_${i}`;
            items[hrid] = { name: `${skill} ${i}`, isTradable: true };
            game.prices[hrid] = 1000 + i;
            actions[`/actions/${skill}/${i}`] = {
                type: `/action_types/${skill}`,
                baseTimeCost: 10e9,
                levelRequirement: { skillHrid: `/skills/${skill}`, level: 1 },
                inputItems: [
                    { itemHrid: '/items/milk', count: 30 },
                    // The same item twice over, once through a chain
                    ...(i > 0 ? [{ itemHrid: `/items/${skill}_${i - 1}`, count: 2 }] : []),
                ],
                ...(i === 5 ? { upgradeItemHrid: `/items/${skill}_4` } : {}),
                outputItems: [{ itemHrid: hrid, count: 1 }],
            };
        }
    }
    game.data = {
        itemDetailMap: items,
        actionDetailMap: actions,
        enhancementLevelTotalBonusMultiplierTable: Array.from({ length: 21 }, (_, i) => i),
        houseRoomDetailMap: {},
    };
    // Enhanced copies, a stack and a worn piece: the loadout wears the best owned
    game.items = [{ itemHrid: TEA, count: 3, itemLocationHrid: BAG }];
    for (const skill of SKILLS) {
        game.items.push({ itemHrid: apron(skill), count: 3, enhancementLevel: 2, itemLocationHrid: BAG });
        game.items.push({ itemHrid: apron(skill), count: 1, enhancementLevel: 7, itemLocationHrid: BAG });
    }
    game.equipment = sealed(
        new Map([[BODY, { itemHrid: apron('crafting'), enhancementLevel: 1, itemLocationHrid: BODY }]])
    );
    game.drinks = {};
    for (const skill of SKILLS) game.drinks[`/action_types/${skill}`] = Object.freeze([{ itemHrid: TEA }]);
    game.actions = [];
    loadoutStore.snapshots = {};
    SKILLS.forEach((skill, i) => {
        loadoutStore.snapshots[i + 1] = {
            name: skill,
            actionTypeHrid: `/action_types/${skill}`,
            isDefault: true,
            drinks: [{ itemHrid: TEA }],
            equipment: [{ itemHrid: apron(skill), enhancementLevel: 2, itemLocationHrid: BODY }],
        };
    });
    const list = Object.keys(items).filter((hrid) => /_\d$/.test(hrid));
    return [...list, ...list.slice(0, 4), '/items/milk', '/items/nothing'];
}

/** What `describeCrafts` did before: the gear resolved afresh for every ask */
function oneAtATime(list, options = {}) {
    const memo = new Map();
    const actionStats = new Map();
    const results = new Map();
    for (const hrid of list) {
        if (results.has(hrid)) continue;
        const described = describeCraft(hrid, { ...options, memo, actionStats });
        if (described) results.set(hrid, described);
    }
    return results;
}

let list;
beforeEach(() => {
    vi.restoreAllMocks();
    list = build();
});

const same = () => {
    const expected = oneAtATime(list);
    const actual = describeCrafts(list);
    expect([...actual]).toEqual([...expected]);
    expect(actual.size).toBe(SKILLS.length * 6);
    return actual;
};

describe('describeCrafts with shared gear', () => {
    test('matches the per-ask figures with a loadout per skill', () => {
        same();
    });

    test('matches them with no loadout at all', () => {
        loadoutStore.snapshots = {};
        same();
    });

    test('matches them while an action is running', () => {
        game.actions = [{ actionHrid: '/actions/tailoring/1', ordinal: 0, characterLoadoutID: 3, isDone: false }];
        same();
    });

    test("matches them under a panel's picked loadout", () => {
        const picked = {
            equipment: new Map([[BODY, { itemHrid: apron('tailoring'), enhancementLevel: 20 }]]),
            drinks: [],
        };
        const overridden = withActionContext('/action_types/tailoring', picked, () => same());
        expect(overridden.get('/items/tailoring_3')).not.toEqual(describeCrafts(list).get('/items/tailoring_3'));
    });

    test('takes new gear, teas and enhancement levels on the next call, memo passed or not', () => {
        const before = describeCrafts(list);
        game.items.push({ itemHrid: apron('tailoring'), count: 1, enhancementLevel: 15, itemLocationHrid: BAG });
        const enhanced = describeCrafts(list).get('/items/tailoring_3');
        expect(enhanced.secondsPerUnit).toBeLessThan(before.get('/items/tailoring_3').secondsPerUnit);
        game.items = game.items.filter((item) => item.itemHrid !== TEA);
        const dry = describeCrafts(list, { memo: new Map() }).get('/items/tailoring_3');
        expect(dry.unitCost).toBeGreaterThan(enhanced.unitCost);
        same();
    });

    test("builds each loadout's gear once per call", () => {
        const built = vi.spyOn(loadoutStore, 'equipmentMapOf');
        describeCrafts(list);
        expect(built).toHaveBeenCalledTimes(SKILLS.length);
        describeCrafts(list);
        expect(built).toHaveBeenCalledTimes(SKILLS.length * 2);
    });
});

describe('withSharedActionContexts', () => {
    const TYPE = '/action_types/crafting';

    test('shares one answer inside the call and keeps nothing after it, throw or not', () => {
        const [first, second] = withSharedActionContexts(() => [
            resolveActionContext(TYPE),
            withSharedActionContexts(() => resolveActionContext(TYPE)),
        ]);
        expect(second).toBe(first);
        expect(resolveActionContext(TYPE)).not.toBe(first);
        expect(() =>
            withSharedActionContexts(() => {
                resolveActionContext(TYPE);
                throw new Error('boom');
            })
        ).toThrow('boom');
        expect(withSharedActionContexts(() => resolveActionContext(TYPE))).not.toBe(first);
        expect(resolveActionContext(TYPE)).not.toBe(resolveActionContext(TYPE));
    });

    test('a panel override still wins inside it and is never kept', () => {
        const picked = { equipment: new Map(), drinks: [] };
        withSharedActionContexts(() => {
            const own = resolveActionContext(TYPE);
            expect(withActionContext(TYPE, picked, () => resolveActionContext(TYPE))).toBe(picked);
            expect(resolveActionContext(TYPE)).toBe(own);
        });
    });
});
