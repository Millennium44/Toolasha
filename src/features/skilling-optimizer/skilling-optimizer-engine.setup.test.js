/** Gear ranked inside a whole setup, on the real calculators: what a row says a change is worth is what it is worth. */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import marketAPI from '../../api/marketplace.js';
import dataManager from '../../core/data-manager.js';
import { attachTalismanBonuses } from '../../utils/talisman-bonuses.js';
import { calculateSkillPerformance } from '../../utils/tea-optimizer.js';
import alchemyProfitCalculator from '../market/alchemy-profit-calculator.js';
import { rankAlchemyType } from '../alchemy/alchemy-rankings.js';

const volume = vi.hoisted(() => ({ cap: null, unmeasured: [] }));
vi.mock('../../utils/liquidity-cap.js', async (importOriginal) => ({
    ...(await importOriginal()),
    capProfitRateCached: ({ goldPerHour }) =>
        volume.cap !== null && goldPerHour > volume.cap
            ? { goldPerHour: volume.cap, capped: true, limit: { note: 'thin' }, unmeasured: volume.unmeasured }
            : { goldPerHour, capped: false, limit: null, unmeasured: volume.unmeasured },
}));

const { evaluateSetup, helpsSkill, optimizeSkill } = await import('./skilling-optimizer-engine.js');

const at = (slot) => `/item_locations/${slot}`;
const TOOL = at('alchemy_tool');
const HANDS = at('hands');
const POUCH = at('pouch');
const CHARM = at('charm');

const gear = (name, type, noncombatStats, { level = 1, skill = 'alchemy', combatStats = {} } = {}) => ({
    hrid: `/items/${name}`,
    name,
    itemLevel: level,
    isTradable: true,
    equipmentDetail: {
        type: `/equipment_types/${type}`,
        noncombatStats,
        noncombatEnhancementBonuses: Object.fromEntries(
            Object.entries(noncombatStats).map(([stat, value]) => [stat, value / 50])
        ),
        combatStats,
        levelRequirements: [{ skillHrid: `/skills/${skill}`, level }],
    },
});
const tea = (name, typeHrid, ratioBoost, flatBoost = 0) => ({
    hrid: `/items/${name}`,
    name,
    isTradable: true,
    consumableDetail: { buffs: [{ typeHrid: `/buff_types/${typeHrid}`, ratioBoost, flatBoost }] },
});
const alchemyDetail = {
    bulkMultiplier: 1,
    isCoinifiable: true,
    decomposeItems: [{ itemHrid: '/items/dust', count: 4 }],
};
const material = (name, extra = {}) => ({
    hrid: `/items/${name}`,
    name,
    itemLevel: 50,
    isTradable: true,
    sellPrice: 1,
    ...extra,
});

const GEM = { actionType: 'decompose', itemHrid: '/items/gem', enhancementLevel: 0 };
const worn = (entries) =>
    new Map(
        entries.map(([slot, name, enhancementLevel = 0]) => [slot, { itemHrid: `/items/${name}`, enhancementLevel }])
    );

function listAt(prices) {
    marketAPI.marketData = Object.fromEntries(
        Object.entries(prices).map(([name, price]) => [
            `/items/${name}`,
            { 0: { a: price, b: price, p: price, v: 10 } },
        ])
    );
    marketAPI.lastFetchTimestamp = Date.now();
    marketAPI.priceVersion++;
}

beforeEach(() => {
    volume.cap = null;
    volume.unmeasured = [];
    globalThis.window ??= globalThis;
    window.Toolasha = { Market: { alchemyProfitCalculator } };
    const items = [
        gear('alembic', 'alchemy_tool', { alchemySpeed: 0.5 }),
        gear('great_alembic', 'alchemy_tool', { alchemySpeed: 0.9 }, { level: 80 }),
        gear('gloves', 'hands', { alchemyEfficiency: 0.1 }),
        gear('gloves_refined', 'hands', { alchemyEfficiency: 0.12 }),
        gear('plate_gloves', 'hands', {}, { combatStats: { armor: 9 } }),
        gear('charm', 'charm', { alchemyExperience: 0.05 }),
        gear('small_pouch', 'pouch', {}),
        gear('giant_pouch', 'pouch', {}, { combatStats: { drinkSlots: 2 } }),
        gear('guzzling_pouch', 'pouch', { drinkConcentration: 0.1 }, { combatStats: { drinkSlots: 2 } }),
        tea('catalytic_tea', 'alchemy_success', 0.05),
        tea('efficiency_tea', 'efficiency', 0, 0.1),
        tea('wisdom_tea', 'wisdom', 0, 0.12),
        tea('alchemy_tea', 'alchemy_level', 0, 3),
        material('gem', { alchemyDetail }),
        material('junk', { alchemyDetail }),
        material('mystery', { alchemyDetail }),
        material('dust'),
    ];
    const action = (type) => ({
        hrid: `/actions/alchemy/${type}`,
        name: type,
        type: '/action_types/alchemy',
        baseTimeCost: 20e9,
        levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
        experienceGain: { skillHrid: '', value: 0 },
    });
    const stew = (name, level) => ({
        hrid: `/actions/cooking/${name}`,
        name,
        type: '/action_types/cooking',
        baseTimeCost: 10e9,
        levelRequirement: { skillHrid: '/skills/cooking', level },
        experienceGain: { skillHrid: '/skills/cooking', value: 10 },
        inputItems: [{ itemHrid: '/items/dust', count: 1 }],
        outputItems: [{ itemHrid: name === 'feast' ? '/items/mystery' : '/items/gem', count: 2 }],
    });
    const actions = [action('coinify'), action('decompose'), action('transmute'), stew('stew', 1), stew('feast', 42)];
    items.push(tea('cooking_tea', 'cooking_level', 0, 3), gear('spatula', 'cooking_tool', { cookingSpeed: 0.3 }));
    dataManager.initClientData = {
        itemDetailMap: Object.fromEntries(items.map((entry) => [entry.hrid, entry])),
        actionDetailMap: Object.fromEntries(actions.map((entry) => [entry.hrid, entry])),
        houseRoomDetailMap: {},
        communityBuffTypeDetailMap: {},
        shopItemDetailMap: {},
        enhancementLevelTotalBonusMultiplierTable: Array.from({ length: 21 }, (_, level) => level),
    };
    dataManager.characterSkills = [
        { skillHrid: '/skills/alchemy', level: 70 },
        { skillHrid: '/skills/cooking', level: 40 },
    ];
    dataManager.characterEquipment = new Map();
    dataManager.characterHouseRooms = new Map();
    dataManager.characterItems = [];
    dataManager.characterActions = [];
    dataManager.actionTypeDrinkSlotsMap = new Map();
    dataManager.characterData = {};
    listAt({ gem: 1000, junk: 90_000, dust: 900, catalytic_tea: 300, efficiency_tea: 300, wisdom_tea: 300 });
});

const TEAS = ['/items/catalytic_tea', '/items/efficiency_tea', '/items/wisdom_tea'];
const setup = () => ({
    equipment: worn([
        [TOOL, 'alembic', 7],
        [HANDS, 'gloves', 5],
        [POUCH, 'guzzling_pouch', 7],
        [CHARM, 'charm'],
    ]),
    teas: TEAS,
});
const direct = ({ equipment, teas }, level = 70) =>
    calculateSkillPerformance('Alchemy', equipment, teas, level, null, { alchemyContext: GEM });
const optimize = (options = {}, level = 70, context = GEM) =>
    optimizeSkill('Alchemy', level, null, context, {
        goal: 'gold',
        alchemySource: 'selected',
        setup: setup(),
        ...options,
    });

describe('a change inside a setup', () => {
    test('is worth exactly the setup with it, less the setup without it', () => {
        const before = direct(setup());
        const result = optimize();
        expect(before.goldPerHour).toBeGreaterThan(0);
        expect(result.goldBaseline).toBe(before.goldPerHour);
        let rows = 0;
        for (const [slot, { progression }] of Object.entries(result.slots)) {
            for (const entry of progression.filter((step) => step.itemHrid)) {
                const changed = setup();
                changed.equipment.set(slot, { itemHrid: entry.itemHrid, enhancementLevel: entry.enhancementLevel });
                const after = direct(changed);
                expect(entry.goldScore - result.goldBaseline).toBeCloseTo(after.goldPerHour - before.goldPerHour, 6);
                expect(entry.xpScore - result.xpBaseline).toBeCloseTo(after.xpPerHour - before.xpPerHour, 6);
                rows++;
            }
        }
        expect(rows).toBeGreaterThan(10);
    });

    test('is not what the same piece is worth on an empty character', () => {
        const start = setup();
        start.equipment.delete(HANDS);
        const gain = (result) => result.slots[HANDS].progression.at(-1).goldScore - result.goldBaseline;
        expect(gain(optimize({ setup: start }))).toBeGreaterThan(gain(optimize({ setup: null })) * 1.2);
    });

    test('refined gear is scored at +10 however low the bucket', () => {
        const step = optimize().slots[HANDS].progression.find((entry) => entry.itemHrid === '/items/gloves_refined');
        expect(step.breakpoint).toBeLessThan(10);
        expect(step.enhancementLevel).toBe(10);
    });

    test('keeps the talismans the setup wears', () => {
        const bonuses = { noncombat: { alchemySpeed: 0.4 }, buffs: {}, combat: {} };
        const plain = optimize();
        const start = setup();
        attachTalismanBonuses(start.equipment, bonuses);
        const slotted = optimize({ setup: start, ownedLevels: new Map([['/items/gloves', 12]]) });
        const top = (result) => result.slots[HANDS].progression.at(-1).goldScore;
        expect(slotted.goldBaseline).toBeGreaterThan(plain.goldBaseline * 1.1);
        expect(top(slotted) / slotted.goldBaseline).toBeCloseTo(top(plain) / plain.goldBaseline, 1);
        expect(direct({ equipment: slotted.achievableEquipment, teas: TEAS }).goldPerHour).toBeGreaterThan(
            slotted.goldBaseline
        );
    });

    test('a slot already at its best is kept as an answer; one holding nothing useful is not', () => {
        const start = setup();
        start.equipment.set(TOOL, { itemHrid: '/items/alembic', enhancementLevel: 20 });
        const result = optimize({ setup: start });
        expect(result.slots[TOOL].progression.every((step) => step.itemHrid === null)).toBe(true);
        // XP-only gear earns no gold
        expect(result.slots[CHARM].progression.every((step) => step.itemHrid === null)).toBe(true);
        expect(optimize({ goal: 'xp' }).slots[CHARM].progression.at(-1).itemHrid).toBe('/items/charm');
        expect(helpsSkill('/items/plate_gloves', 'Alchemy')).toBe(false);
        expect(helpsSkill('/items/gloves', 'Alchemy')).toBe(true);
    });

    test('owned gear is only put on where it earns more than the piece worn', () => {
        const owned = new Map([
            ['/items/alembic', 7],
            ['/items/gloves', 2],
            ['/items/gloves_refined', 11],
        ]);
        const { achievableEquipment } = optimize({ ownedLevels: owned });
        expect(achievableEquipment.get(HANDS)).toEqual({ itemHrid: '/items/gloves_refined', enhancementLevel: 11 });
        expect(achievableEquipment.get(TOOL)).toEqual({ itemHrid: '/items/alembic', enhancementLevel: 7 });
    });
});

describe('what a setup earns', () => {
    test('teas past the drink slots are not drunk, so the pouch counts', () => {
        const start = setup();
        const full = evaluateSetup('Alchemy', start, 70, null, { alchemyContext: GEM });
        expect(full.teasNotDrunk).toEqual([]);
        expect(full.goldPerHour).toBe(direct(start).goldPerHour);
        start.equipment.set(POUCH, { itemHrid: '/items/small_pouch', enhancementLevel: 0 });
        const small = evaluateSetup('Alchemy', start, 70, null, { alchemyContext: GEM });
        expect(small.teasNotDrunk).toEqual(['/items/efficiency_tea', '/items/wisdom_tea']);
        expect(small.goldPerHour).toBe(direct({ ...start, teas: TEAS.slice(0, 1) }).goldPerHour);
        const pouches = optimize({ setup: start }).slots[POUCH].progression;
        expect(pouches.at(-1).goldScore).toBeGreaterThan(small.goldPerHour);
    });

    test('is what Best Items says of the same item, gear and teas, catalyst included', () => {
        const start = setup();
        for (const [slot, item] of start.equipment) dataManager.characterEquipment.set(slot, item);
        dataManager.actionTypeDrinkSlotsMap.set(
            '/action_types/alchemy',
            TEAS.map((itemHrid) => ({ itemHrid }))
        );
        dataManager.characterItems = TEAS.map((itemHrid) => ({
            itemHrid,
            count: 9,
            itemLocationHrid: '/item_locations/inventory',
        }));
        for (const prices of [{}, { catalyst_of_decomposition: 1 }]) {
            listAt({ gem: 1000, dust: 900, catalytic_tea: 300, efficiency_tea: 300, wisdom_tea: 300, ...prices });
            const row = rankAlchemyType('decompose').find((entry) => entry.itemHrid === '/items/gem');
            const shown = evaluateSetup('Alchemy', start, 70, null, { alchemyContext: GEM });
            expect(shown.goldPerHour).toBeCloseTo(row.profitPerHour, 6);
            expect(shown.xpPerHour).toBeCloseTo(row.xpPerHour, 6);
        }
    });

    test('is held to the market volume, and so is every gain', () => {
        const free = direct(setup()).goldPerHour;
        volume.cap = free + 5;
        const result = optimize({ volumeCap: true });
        expect(result.goldBaseline).toBe(free);
        for (const { progression } of Object.values(result.slots)) {
            for (const step of progression) expect(step.goldScore - result.goldBaseline).toBeLessThanOrEqual(5);
        }
        expect(optimize({ volumeCap: false }).slots[HANDS].progression.at(-1).goldScore).toBeGreaterThan(free + 5);

        volume.cap = 10;
        const held = evaluateSetup('Alchemy', setup(), 70, null, { alchemyContext: GEM, volumeCap: true });
        expect(held).toMatchObject({ goldPerHour: 10, uncappedGoldPerHour: free, liquidityLimit: { note: 'thin' } });
    });

    test('a loss is 0 with its size beside it, and shrinking it is never a gain', () => {
        const junk = { ...GEM, itemHrid: '/items/junk' };
        for (const start of [setup(), null]) {
            const result = optimize({ setup: start }, 70, junk);
            expect(result.goldBaseline).toBe(0);
            expect(result.performance.signedGoldPerHour).toBeLessThan(0);
            expect(Object.values(result.slots).flatMap((slot) => slot.progression.filter((s) => s.itemHrid))).toEqual(
                []
            );
        }
    });

    test('an item nobody prices has no figure and is flagged', () => {
        const mystery = { ...GEM, itemHrid: '/items/mystery' };
        const result = optimize({}, 70, mystery);
        expect(result.goldBaseline).toBe(0);
        expect(result.goldHasMissingPrices).toBe(true);
        expect(result.performance.alchemyProfitData).toBeNull();
    });

    test('no item priced: XP from a representative one, no gold, whatever is running', () => {
        dataManager.characterActions = [
            {
                actionHrid: '/actions/alchemy/decompose',
                primaryItemHash: '1::/item_locations/inventory::/items/gem::0',
            },
        ];
        const result = optimize({ alchemySource: null, goal: 'xp' }, 70, null);
        expect(result.alchemyContext).toBeNull();
        expect(result.xpBaseline).toBeGreaterThan(0);
        expect(result.goldBaseline).toBe(0);
        expect(result.performance.signedGoldPerHour).toBeNull();
    });

    test('the shop’s price is the item’s when it is the lower one', () => {
        const shop = { ...GEM, inputBuyOverride: (hrid) => (hrid === '/items/gem' ? 200 : null) };
        const read = (context) => evaluateSetup('Alchemy', setup(), 70, null, { alchemyContext: context });
        expect(read(shop).goldPerHour).toBeGreaterThan(read(GEM).goldPerHour);
        // Everything the action yields is priced here, so only the item itself could be the unpriced part
        const { unpricedOutputs } = read(GEM).alchemyProfitData;
        const yields = Object.fromEntries(unpricedOutputs.map((hrid) => [hrid.replace('/items/', ''), 5]));
        const teas = { catalytic_tea: 300, efficiency_tea: 300, wisdom_tea: 300 };
        listAt({ gem: 1000, dust: 900, ...teas, ...yields });
        const mystery = { ...GEM, itemHrid: '/items/mystery', inputBuyOverride: () => 200 };
        expect(read(mystery)).toMatchObject({ hasMissingPrices: false });
        expect(read(mystery).goldPerHour).toBeGreaterThan(0);
    });
});

test('an action only the setup’s own tea unlocks is scored, and not without it', () => {
    const feast = new Set(['/actions/cooking/feast']);
    const run = (teas) => optimizeSkill('Cooking', 40, feast, null, { setup: { equipment: new Map(), teas } });
    const unlocked = run(['/items/cooking_tea']);
    expect(unlocked.xpBaseline).toBeGreaterThan(0);
    expect(unlocked.slots[at('cooking_tool')].progression.at(-1).itemHrid).toBe('/items/spatula');
    expect(run([]).xpBaseline).toBe(0);
});

test('one figure alone, and prices shared between calls, answer the same as the whole call', () => {
    const args = ['Cooking', new Map(), [], 60, null];
    const whole = calculateSkillPerformance(...args);
    expect(whole.goldPerHour).toBeGreaterThan(0);
    expect(whole.hasMissingPrices).toBe(true);
    const sharedPrices = {};
    for (let i = 0; i < 2; i++) {
        expect(calculateSkillPerformance(...args, { only: 'xp', sharedPrices }).xpPerHour).toBe(whole.xpPerHour);
        const gold = calculateSkillPerformance(...args, { only: 'gold', sharedPrices });
        expect(gold.goldPerHour).toBe(whole.goldPerHour);
        expect(gold.hasMissingPrices).toBe(whole.hasMissingPrices);
    }
});

test('a production row is worth what its setup earns with it, in gold too', () => {
    const teas = ['/items/cooking_tea'];
    const result = optimizeSkill('Cooking', 60, null, null, { setup: { equipment: new Map(), teas } });
    const rows = result.slots[at('cooking_tool')].progression.filter((step) => step.itemHrid);
    expect(rows.length).toBeGreaterThan(3);
    for (const { itemHrid, enhancementLevel, goldScore, xpScore } of rows) {
        const wearing = new Map([[at('cooking_tool'), { itemHrid, enhancementLevel }]]);
        const after = calculateSkillPerformance('Cooking', wearing, teas, 60, null);
        expect(after.goldPerHour).toBeGreaterThan(result.goldBaseline);
        expect([goldScore, xpScore]).toEqual([after.goldPerHour, after.xpPerHour]);
    }
});
