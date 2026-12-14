import { describe, test, expect, vi, beforeEach } from 'vitest';

/** Prices by `hrid|level`, per side; anything absent is unpriced */
const prices = vi.hoisted(() => ({ buy: {}, sell: {} }));
/** Ability books nothing prices */
const unpricedBooks = vi.hoisted(() => new Set());

vi.mock('../../core/data-manager.js', () => ({
    default: { getInventory: () => null, getInitClientData: () => null, characterData: {} },
}));
vi.mock('./combat-sim-adapter.js', () => ({
    seedSimPriceCache: vi.fn((cache) => cache),
    buildGameDataPayload: vi.fn(),
    calculateSimRevenue: vi.fn(),
    recomputeLevelGapDebuffs: vi.fn(),
    getGuildBuffDetailMap: () => ({}),
    guildBuffMaxLevel: () => 20,
    applyGuildBuffLevel: () => [],
}));
vi.mock('./combat-sim-runner.js', () => ({
    runSimulation: vi.fn(),
    runLabyrinthSimulation: vi.fn(),
    getMaxWorkers: () => 4,
    plannedWorkerCount: vi.fn(() => 1),
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price, rate = 0.04) => price * (1 - rate),
    calculateValueAfterTax: (price, rate = 0.04) => price * (1 - rate),
    outputTaxRate: (rate = 0.04) => rate,
    resolveItemPrice: vi.fn((hrid, { enhancementLevel = 0, side = 'sell' } = {}) => {
        const price = prices[side === 'buy' ? 'buy' : 'sell'][`${hrid}|${enhancementLevel}`];
        return price == null
            ? { price: null, missing: true, custom: false, estimated: false }
            : { price, missing: false, custom: false, estimated: false };
    }),
}));
vi.mock('../../utils/ability-cost-calculator.js', async (importOriginal) => ({
    ...(await importOriginal()),
    explainAbilityCost: vi.fn((hrid) => ({ total: unpricedBooks.has(hrid) ? null : 1000 })),
}));

import {
    Holdings,
    MIN_SWITCH_HOURS,
    buildKitForMatch,
    buildSwitchedKit,
    listSwitchWeapons,
    priceSwitch,
    runSwitchSims,
    switchStyles,
    weaponStyleKey,
    weaponsForStyle,
} from './weapon-switch.js';

const TWO = '/equipment_types/two_hand';
const MAIN = '/equipment_types/main_hand';
const OFF = '/equipment_types/off_hand';
const BODY = '/equipment_types/body';
const FEET = '/equipment_types/feet';
const CHARM = '/equipment_types/charm';

const req = (skill, level) => [{ skillHrid: `/skills/${skill}`, level }];
const weapon = (name, type, itemLevel, stats, levelRequirements = []) => ({
    name,
    itemLevel,
    isTradable: true,
    equipmentDetail: { type, combatStats: stats, levelRequirements },
});
const drink = (name, unique, type, itemLevel) => ({
    name,
    itemLevel,
    categoryHrid: '/item_categories/drink',
    consumableDetail: {
        buffs: [{ uniqueHrid: unique, typeHrid: type }],
        usableInActionTypeMap: { '/action_types/combat': true },
        defaultCombatTriggers: [{ conditionHrid: `/combat_trigger_conditions/${name}` }],
    },
});
const damage = (style, element) => ({
    abilityEffects: [{ effectType: '/ability_effect_types/damage', combatStyleHrid: `/combat_styles/${style}` }],
    ...(element ? { damageType: element } : {}),
});
const buff = (type, skill) => ({
    abilityEffects: [
        {
            effectType: '/ability_effect_types/buff',
            buffs: [{ typeHrid: type, ...(skill ? { multiplierForSkillHrid: skill } : {}) }],
        },
    ],
});

function gameData() {
    return {
        itemDetailMap: {
            // Real hrids; finisher 0.3 plain, 0.32 refined
            '/items/taurus_slasher': weapon('Taurus Slasher', TWO, 90, { slashDamage: 0.8, finisher: 0.3 }),
            '/items/taurus_slasher_refined': weapon('Taurus Slasher ★', TWO, 90, {
                slashDamage: 0.9,
                finisher: 0.32,
            }),
            '/items/vampiric_bow': weapon('Vampiric Bow', TWO, 85, { rangedDamage: 0.6 }, req('ranged', 85)),
            '/items/cursed_bow': weapon('Cursed Bow', TWO, 95, { rangedDamage: 0.8 }, req('ranged', 95)),
            '/items/cursed_bow_refined': weapon('Cursed Bow ★', TWO, 95, { rangedDamage: 0.9 }, req('ranged', 95)),
            '/items/sundering_crossbow': weapon('Sundering Crossbow', MAIN, 95, { rangedDamage: 0.7 }),
            '/items/furious_spear': weapon('Furious Spear', TWO, 95, { stabDamage: 0.8 }),
            '/items/chaotic_flail': weapon('Chaotic Flail', TWO, 95, { smashDamage: 0.8 }),
            '/items/griffin_bulwark': weapon('Griffin Bulwark', TWO, 95, { defensiveDamage: 0.8, armor: 50 }),
            '/items/regal_sword': weapon('Regal Sword', MAIN, 95, { slashDamage: 0.7 }),
            '/items/blazing_trident': weapon(
                'Blazing Trident',
                TWO,
                95,
                { magicDamage: 0.8, damageType: '/damage_types/fire' },
                req('magic', 95)
            ),
            '/items/manticore_shield': weapon('Manticore Shield', OFF, 85, { rangedAccuracy: 0.1, armor: 10 }),
            '/items/vision_shield': weapon('Vision Shield', OFF, 85, { stabAccuracy: 0.1, armor: 10 }),
            '/items/maelstrom_plate_body': weapon('Maelstrom Plate Body', BODY, 95, { stabAccuracy: 0.1, armor: 30 }),
            '/items/kraken_tunic': weapon('Kraken Tunic', BODY, 95, { rangedDamage: 0.1 }, req('ranged', 95)),
            '/items/kraken_tunic_refined': weapon('Kraken Tunic ★', BODY, 95, { rangedDamage: 0.12 }),
            '/items/revenant_tunic': weapon('Revenant Tunic', BODY, 85, { rangedDamage: 0.08 }),
            '/items/royal_fire_robe_top': weapon('Royal Fire Robe Top', BODY, 95, {
                magicDamage: 0.1,
                fireAmplify: 0.1,
            }),
            '/items/pathbreaker_boots': weapon('Pathbreaker Boots', FEET, 95, { armor: 20 }),
            '/items/expert_melee_charm': weapon('Melee Charm', CHARM, 50, { focusTraining: '/skills/melee' }),
            '/items/expert_ranged_charm': weapon('Ranged Charm', CHARM, 50, { focusTraining: '/skills/ranged' }),
            '/items/untradable_cape': {
                ...weapon('Cape', '/equipment_types/back', 50, { armor: 1 }),
                isTradable: false,
            },
            '/items/melee_coffee': drink('melee_coffee', '/buff_uniques/melee', '/buff_types/melee_level', 1),
            '/items/super_melee_coffee': drink(
                'super_melee_coffee',
                '/buff_uniques/melee',
                '/buff_types/melee_level',
                2
            ),
            '/items/ranged_coffee': drink('ranged_coffee', '/buff_uniques/ranged', '/buff_types/ranged_level', 1),
            '/items/super_ranged_coffee': drink(
                'super_ranged_coffee',
                '/buff_uniques/ranged',
                '/buff_types/ranged_level',
                2
            ),
            '/items/wisdom_coffee': drink('wisdom_coffee', '/buff_uniques/wisdom', '/buff_types/wisdom', 1),
        },
        abilityDetailMap: {
            '/abilities/fierce_aura': {
                name: 'Fierce Aura',
                isSpecialAbility: true,
                ...buff('/buff_types/physical_amplify', '/skills/melee'),
            },
            '/abilities/critical_aura': {
                name: 'Critical Aura',
                isSpecialAbility: true,
                ...buff('/buff_types/critical_rate'),
            },
            '/abilities/cleave': { name: 'Cleave', ...damage('slash') },
            '/abilities/maim': { name: 'Maim', ...damage('slash') },
            '/abilities/precision': { name: 'Precision', ...buff('/buff_types/accuracy') },
            '/abilities/pestilent_shot': { name: 'Pestilent Shot', ...damage('ranged') },
            '/abilities/steady_shot': { name: 'Steady Shot', ...damage('ranged') },
            '/abilities/fireball': { name: 'Fireball', ...damage('magic', '/damage_types/fire') },
        },
        enhancementLevelTotalBonusMultiplierTable: Array.from({ length: 21 }, (_, level) => level * 2),
    };
}

const trig = (condition) => [
    {
        dependencyHrid: '/combat_trigger_dependencies/self',
        conditionHrid: `/combat_trigger_conditions/${condition}`,
        comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
        value: 10,
    },
];

/** A slash player in a Taurus Slasher, keyed the way the game keys a DTO */
function slasher({ hrid = 'player1', refined = false, level = 10 } = {}) {
    return {
        hrid,
        staminaLevel: 100,
        intelligenceLevel: 100,
        attackLevel: 100,
        meleeLevel: 100,
        defenseLevel: 100,
        rangedLevel: 100,
        magicLevel: 50,
        equipment: {
            [TWO]: {
                hrid: refined ? '/items/taurus_slasher_refined' : '/items/taurus_slasher',
                enhancementLevel: level,
            },
            [BODY]: { hrid: '/items/maelstrom_plate_body', enhancementLevel: 8 },
            [FEET]: { hrid: '/items/pathbreaker_boots', enhancementLevel: 5 },
            [CHARM]: { hrid: '/items/expert_melee_charm', enhancementLevel: 0 },
        },
        abilities: [
            { hrid: '/abilities/fierce_aura', level: 50, triggers: trig('current_hp') },
            { hrid: '/abilities/cleave', level: 60, triggers: trig('current_mp') },
            { hrid: '/abilities/maim', level: 40, triggers: trig('fierce_aura') },
            { hrid: '/abilities/precision', level: 30, triggers: trig('melee_coffee') },
            null,
        ],
        food: [null, null, null],
        drinks: [{ hrid: '/items/melee_coffee', triggers: trig('melee_coffee') }, null, null],
        houseRooms: {},
    };
}

const learned = [
    { abilityHrid: '/abilities/critical_aura', level: 20 },
    { abilityHrid: '/abilities/pestilent_shot', level: 35 },
    { abilityHrid: '/abilities/steady_shot', level: 10 },
];

/** Inventory rows: duplicates at two levels, a ★ held at +10, a +5 tunic */
const inventory = [
    { itemHrid: '/items/cursed_bow', enhancementLevel: 3, count: 1, itemLocationHrid: '/item_locations/inventory' },
    { itemHrid: '/items/cursed_bow', enhancementLevel: 7, count: 1, itemLocationHrid: '/item_locations/inventory' },
    {
        itemHrid: '/items/cursed_bow_refined',
        enhancementLevel: 10,
        count: 1,
        itemLocationHrid: '/item_locations/inventory',
    },
    { itemHrid: '/items/kraken_tunic', enhancementLevel: 5, count: 1, itemLocationHrid: '/item_locations/inventory' },
    // A listing on the market is not held
    {
        itemHrid: '/items/kraken_tunic',
        enhancementLevel: 8,
        count: 1,
        itemLocationHrid: '/item_locations/marketplace',
    },
];

const self =
    (dto, items = inventory) =>
    () =>
        new Holdings({ dto, isSelf: true, items, abilities: learned });

beforeEach(() => {
    prices.buy = {};
    prices.sell = {};
    unpricedBooks.clear();
});

describe('styles', () => {
    test('groups weapons as the game does: melee by damage, bulwark apart, magic by element', () => {
        const data = gameData();
        const key = (hrid) => weaponStyleKey(hrid, data.itemDetailMap[hrid]);
        expect(key('/items/taurus_slasher')).toBe('slash');
        expect(key('/items/griffin_bulwark')).toBe('bulwark');
        expect(key('/items/chaotic_flail')).toBe('smash');
        expect(key('/items/blazing_trident')).toBe('magic_fire');
        expect(key('/items/cursed_bow')).toBe('ranged');
        expect(switchStyles(slasher(), data).sort()).toEqual(['bulwark', 'magic_fire', 'ranged', 'smash', 'stab']);
    });

    test('a weapon the character cannot wear is listed greyed with why', () => {
        const rows = listSwitchWeapons(slasher(), gameData());
        const trident = rows.find((row) => row.hrid === '/items/blazing_trident');
        expect(trident.wearable).toBe(false);
        expect(trident.unmet).toEqual(['Magic 95 (has 50)']);
        expect(rows.find((row) => row.hrid === '/items/taurus_slasher').isCurrent).toBe(true);
    });

    test('a style whose every weapon is unwearable offers none and says why', () => {
        const out = weaponsForStyle(slasher(), gameData(), 'magic_fire', {
            match: 'equivalent',
            makeHoldings: self(slasher()),
        });
        expect(out.weapons).toEqual([]);
        expect(out.unwearable).toEqual([
            { hrid: '/items/blazing_trident', name: 'Blazing Trident', unmet: ['Magic 95 (has 50)'] },
        ]);
    });
});

describe('the switched kit', () => {
    test('equivalent tier: a two-hander for a bow swaps abilities, triggers, gear, charm and coffee', () => {
        const dto = slasher();
        const kit = buildSwitchedKit(dto, '/items/cursed_bow', gameData(), { holdings: self(dto)() });
        expect(kit.ok).toBe(true);
        // +10 worn: a bow held only at +3 and +7 is bought at +10
        expect(kit.weapon).toEqual({ hrid: '/items/cursed_bow', slot: TWO, level: 10, held: false });
        expect(kit.dto.equipment[TWO]).toEqual({ hrid: '/items/cursed_bow', enhancementLevel: 10 });
        expect(kit.offHand).toEqual({ action: 'none' });
        // Plate +8 → the plain tunic of its tier at +8 (the held +5 is not that level; the ★ is not plain)
        expect(kit.dto.equipment[BODY]).toEqual({ hrid: '/items/kraken_tunic', enhancementLevel: 8 });
        expect(kit.dto.equipment[CHARM]).toEqual({ hrid: '/items/expert_ranged_charm', enhancementLevel: 0 });
        // Defensive boots fit anybody and stay
        expect(kit.dto.equipment[FEET]).toEqual({ hrid: '/items/pathbreaker_boots', enhancementLevel: 5 });

        const [aura, slot1, slot2, slot3] = kit.dto.abilities;
        expect(aura).toEqual({ hrid: '/abilities/critical_aura', level: 20, triggers: trig('current_hp') });
        expect(slot1).toEqual({ hrid: '/abilities/pestilent_shot', level: 35, triggers: trig('current_mp') });
        // Its trigger named the aura that left: the new ability starts on its defaults
        expect(slot2).toEqual({ hrid: '/abilities/steady_shot', level: 10, triggers: null });
        // Kept, but its trigger watched the coffee that left
        expect(slot3).toEqual({ hrid: '/abilities/precision', level: 30, triggers: null });
        expect(kit.triggerResets).toEqual([
            {
                kind: 'ability',
                index: 3,
                hrid: '/abilities/precision',
                condition: '/combat_trigger_conditions/melee_coffee',
            },
        ]);
        expect(kit.dto.drinks[0].hrid).toBe('/items/ranged_coffee');
        expect(kit.learns).toEqual([]);
        expect(kit.buys.map((b) => `${b.hrid}+${b.level}`)).toEqual([
            '/items/cursed_bow+10',
            '/items/kraken_tunic+8',
            '/items/expert_ranged_charm+0',
        ]);
        expect(kit.sells.map((s) => `${s.hrid}+${s.level}`).sort()).toEqual([
            '/items/expert_melee_charm+0',
            '/items/maelstrom_plate_body+8',
            '/items/taurus_slasher+10',
        ]);
        // The original is untouched
        expect(dto.equipment[TWO].hrid).toBe('/items/taurus_slasher');
    });

    test('held, else +0: the best held copy of duplicates, the held gear, nothing bought above +0', () => {
        const dto = slasher();
        const kit = buildSwitchedKit(dto, '/items/cursed_bow', gameData(), { holdings: self(dto)(), match: 'held' });
        expect(kit.weapon).toMatchObject({ level: 7, held: true });
        expect(kit.dto.equipment[BODY]).toEqual({ hrid: '/items/kraken_tunic', enhancementLevel: 5 });
        expect(kit.buys.map((b) => `${b.hrid}+${b.level}`)).toEqual(['/items/expert_ranged_charm+0']);
    });

    test('equivalent tier keeps ★ for ★: a worn ★ +10 switches to the ★ bow held at +10', () => {
        const dto = slasher({ refined: true });
        const pick = weaponsForStyle(dto, gameData(), 'ranged', { match: 'equivalent', makeHoldings: self(dto) });
        expect(pick.weapons).toEqual(['/items/cursed_bow_refined']);
        const kit = buildSwitchedKit(dto, pick.weapons[0], gameData(), { holdings: self(dto)() });
        expect(kit.weapon).toMatchObject({ level: 10, held: true });
        expect(kit.buys.some((b) => b.role === 'weapon')).toBe(false);
    });

    test('held mode with nothing held of the style buys the cheapest at the worn tier, plain for plain', () => {
        const dto = slasher();
        prices.buy['/items/vampiric_bow|0'] = 4e6;
        prices.buy['/items/cursed_bow|0'] = 6e6;
        const pick = weaponsForStyle(dto, gameData(), 'ranged', {
            match: 'held',
            makeHoldings: () => new Holdings({ dto, isSelf: true, items: [], abilities: [] }),
        });
        // Taurus is item level 90: the 95 tier is above it, so the 85 bow
        expect(pick.weapons).toEqual(['/items/vampiric_bow']);
    });

    test('two-hand to one-hand adds an off hand at the weapon level; one-hand to two-hand drops it', () => {
        const dto = slasher();
        const kit = buildSwitchedKit(dto, '/items/sundering_crossbow', gameData(), { holdings: self(dto)() });
        expect(kit.offHand).toEqual({ action: 'added', hrid: '/items/manticore_shield', level: 10, held: false });
        expect(kit.dto.equipment[TWO]).toBeNull();
        expect(kit.dto.equipment[OFF]).toEqual({ hrid: '/items/manticore_shield', enhancementLevel: 10 });

        const sword = {
            ...slasher(),
            equipment: {
                [MAIN]: { hrid: '/items/regal_sword', enhancementLevel: 4 },
                [OFF]: { hrid: '/items/vision_shield', enhancementLevel: 6 },
            },
        };
        const back = buildSwitchedKit(sword, '/items/cursed_bow', gameData(), { holdings: self(sword)() });
        expect(back.offHand).toEqual({ action: 'dropped', hrid: '/items/vision_shield', level: 6 });
        expect(back.dto.equipment[OFF]).toBeNull();
        expect(back.dto.equipment[MAIN]).toBeNull();
        expect(back.sells.map((s) => s.hrid).sort()).toEqual(['/items/regal_sword', '/items/vision_shield']);
    });

    test('a two-hander with no off hand to drop says none', () => {
        const dto = slasher();
        const kit = buildSwitchedKit(dto, '/items/furious_spear', gameData(), { holdings: self(dto)() });
        expect(kit.offHand).toEqual({ action: 'none' });
        // Melee to melee: nothing style-locked moves
        expect(kit.abilities).toEqual([]);
        expect(kit.gear).toEqual([]);
    });

    test('no ability of the new style held: the guide ability is learned at Lv1, or the slot left empty', () => {
        const dto = { ...slasher(), magicLevel: 100 };
        const data = gameData();
        const holdings = new Holdings({ dto, isSelf: true, items: [], abilities: [] });
        const kit = buildSwitchedKit(dto, '/items/blazing_trident', data, { holdings });
        // Fierce Aura reads Melee: the guide's Critical Aura, not held, is learned too
        expect(kit.learns).toEqual([
            { hrid: '/abilities/critical_aura', level: 1 },
            { hrid: '/abilities/fireball', level: 1 },
        ]);
        expect(kit.dto.abilities[1]).toMatchObject({ hrid: '/abilities/fireball', level: 1 });
        // Maim's slot: nothing else of the style exists to put there
        expect(kit.dto.abilities[2]).toBeNull();
        expect(kit.notes.some((note) => note.includes('slot 2'))).toBe(true);
    });

    test('the same weapon, an unwearable one and a non-weapon build nothing', () => {
        const dto = slasher();
        const data = gameData();
        expect(buildSwitchedKit(dto, '/items/taurus_slasher', data, { holdings: self(dto)() }).reason).toBe(
            'same_weapon'
        );
        const no = buildSwitchedKit(dto, '/items/blazing_trident', data, { holdings: self(dto)() });
        expect(no).toMatchObject({ ok: false, reason: 'unwearable', unmet: ['Magic 95 (has 50)'] });
        expect(buildSwitchedKit(dto, '/items/kraken_tunic', data, { holdings: self(dto)() }).reason).toBe(
            'unknown_weapon'
        );
    });

    test('a party member who is not the live character holds only what they wear', () => {
        const dto = slasher({ hrid: 'player2' });
        const holdings = new Holdings({ dto, isSelf: false, items: inventory, abilities: learned });
        expect(holdings.known).toBe(false);
        expect(holdings.levels('/items/cursed_bow')).toEqual([]);
        expect(holdings.abilityLevel('/abilities/pestilent_shot')).toBe(0);
        expect(holdings.abilityLevel('/abilities/cleave')).toBe(60);
    });
});

describe('the switch cost', () => {
    test('unpriced at a level is partial and named; sales are taxed once, floored per unit', () => {
        const dto = slasher();
        const data = gameData();
        prices.buy['/items/kraken_tunic|8'] = 2e6;
        prices.buy['/items/expert_ranged_charm|0'] = 50001;
        prices.sell['/items/taurus_slasher|10'] = 10e6;
        prices.sell['/items/maelstrom_plate_body|8'] = 2e6;
        prices.sell['/items/expert_melee_charm|0'] = 25;
        const kit = buildSwitchedKit(dto, '/items/cursed_bow', data, { holdings: self(dto)() });
        const cost = priceSwitch(kit, { gameData: data, isSelf: true, taxRate: 0.04 });
        expect(cost.unpricedBuys).toEqual(['Cursed Bow +10']);
        expect(cost.partial).toBe('atLeast');
        expect(cost.buy).toBe(2e6 + 50001);
        // 25 × 0.96 = 24
        expect(cost.sell).toBe(9.6e6 + 1.92e6 + 24);
        expect(cost.net).toBe(cost.buy - cost.sell);
    });

    test('an untradable piece is kept, an unpriced sale marks the net an upper bound', () => {
        const data = gameData();
        const kit = { buys: [], learns: [{ hrid: '/abilities/fireball' }], sells: [] };
        kit.sells.push({ hrid: '/items/untradable_cape', level: 0 }, { hrid: '/items/taurus_slasher', level: 3 });
        const cost = priceSwitch(kit, { gameData: data, isSelf: false, taxRate: 0 });
        expect(cost.kept).toEqual(['Cape']);
        expect(cost.unpricedSells).toEqual(['Taurus Slasher +3']);
        expect(cost.learn).toBe(1000);
        expect(cost.partial).toBe('atMost');
        unpricedBooks.add('/abilities/fireball');
        expect(priceSwitch(kit, { gameData: data, isSelf: false, taxRate: 0 }).unpricedBuys).toEqual(['Fireball book']);
    });
});

describe('same total cost', () => {
    const pricing = (data) => ({ gameData: data, isSelf: true, taxRate: 0.04 });

    test('the highest level whose buys fit the old kit sold after tax, skipping a level nothing prices', () => {
        const dto = slasher();
        const data = gameData();
        prices.sell['/items/taurus_slasher|10'] = 10e6;
        prices.sell['/items/maelstrom_plate_body|8'] = 2e6;
        prices.sell['/items/expert_melee_charm|0'] = 1e5;
        for (const [level, bow, tunic, charm] of [
            [0, 5e6, 1e6, 5e4],
            [5, 7e6, 1.5e6, 8e4],
            [8, 9e6, 2e6, 1e5],
            [9, 30e6, 3e6, 2e5],
        ]) {
            prices.buy[`/items/cursed_bow|${level}`] = bow;
            prices.buy[`/items/kraken_tunic|${level}`] = tunic;
            prices.buy[`/items/expert_ranged_charm|${level}`] = charm;
        }
        // Level 10 is unpriced (skipped), 9 is over budget, 8 fits
        const out = buildKitForMatch(dto, ['/items/cursed_bow'], data, {
            match: 'budget',
            makeHoldings: () => new Holdings({ dto, isSelf: true, items: [], abilities: learned }),
            pricing: pricing(data),
            maxLevel: 10,
        });
        expect(out.budget).toMatchObject({ value: 9.6e6 + 1.92e6 + 96000, level: 8, overBudget: false });
        expect(out.kit.weapon).toMatchObject({ level: 8, held: false });
        expect(out.kit.dto.equipment[BODY]).toEqual({ hrid: '/items/kraken_tunic', enhancementLevel: 8 });
        expect(out.kit.match).toBe('budget');
    });

    test('nothing fits: the cheapest kit at +0, marked over budget', () => {
        const dto = slasher();
        const data = gameData();
        prices.sell['/items/taurus_slasher|10'] = 1;
        prices.buy['/items/cursed_bow|0'] = 5e6;
        const out = buildKitForMatch(dto, ['/items/cursed_bow'], data, {
            match: 'budget',
            makeHoldings: () => new Holdings({ dto, isSelf: true, items: [], abilities: learned }),
            pricing: pricing(data),
            maxLevel: 3,
        });
        expect(out.budget.overBudget).toBe(true);
        expect(out.kit.weapon.level).toBe(0);
        expect(out.budget.unpriced).toContain('Maelstrom Plate Body +8');
    });
});

describe('running the kits', () => {
    test('party of 3, switch on slot 2: only that player changes, one seed, at least 100 hours', async () => {
        const party = [slasher({ hrid: 'player1' }), slasher({ hrid: 'player2' }), slasher({ hrid: 'player3' })];
        const data = gameData();
        const holdings = new Holdings({ dto: party[1], isSelf: false });
        const kit = buildSwitchedKit(party[1], '/items/cursed_bow', data, { holdings });
        const calls = [];
        const runSim = vi.fn(async (params, _progress, options) => {
            calls.push({ params, options });
            return { tag: params.playerDTOs[1].equipment[TWO].hrid };
        });
        const out = await runSwitchSims({
            gameData: data,
            playerDTOs: party,
            playerHrid: 'player2',
            kits: [
                { key: 'current', dto: party[1] },
                { key: 'switched', dto: kit.dto },
            ],
            zoneHrid: '/actions/combat/x',
            difficultyTier: 0,
            hours: 10,
            communityBuffs: {},
            concurrency: 2,
            workersPerRun: 2,
            runSim,
            measure: (result, _data, playerHrid, hours) => ({ tag: result.tag, playerHrid, hours }),
        });
        expect(out.stopped).toBe(false);
        expect(out.hours).toBe(MIN_SWITCH_HOURS);
        expect(out.metrics.get('switched')).toEqual({ tag: '/items/cursed_bow', playerHrid: 'player2', hours: 100 });
        expect(out.metrics.get('current').tag).toBe('/items/taurus_slasher');
        expect(new Set(calls.map((c) => c.params.seed)).size).toBe(1);
        expect(calls.every((c) => c.options.workers === 2 && c.options.preempt === false)).toBe(true);
        for (const call of calls) {
            expect(call.params.playerDTOs[0]).toBe(party[0]);
            expect(call.params.playerDTOs[2]).toBe(party[2]);
            expect(call.params.hours).toBe(100);
        }
    });

    test('a stopped ranking keeps what finished and starts nothing more', async () => {
        const controller = new AbortController();
        const dto = slasher();
        const runSim = vi.fn(async () => {
            controller.abort();
            return {};
        });
        const out = await runSwitchSims({
            gameData: gameData(),
            playerDTOs: [dto],
            playerHrid: 'player1',
            kits: [
                { key: 'a', dto },
                { key: 'b', dto },
                { key: 'c', dto },
            ],
            zoneHrid: 'z',
            difficultyTier: 0,
            hours: 200,
            communityBuffs: {},
            signal: controller.signal,
            runSim,
            measure: () => ({}),
        });
        expect(out.stopped).toBe(true);
        expect(runSim).toHaveBeenCalledTimes(1);
        expect(out.metrics.size).toBe(0);
    });

    test('a run rejected by the stop is a stop, not an error', async () => {
        const controller = new AbortController();
        const dto = slasher();
        const runSim = vi.fn(async () => {
            controller.abort();
            throw new Error('Simulation canceled.');
        });
        const out = await runSwitchSims({
            gameData: gameData(),
            playerDTOs: [dto],
            playerHrid: 'player1',
            kits: [{ key: 'a', dto }],
            zoneHrid: 'z',
            difficultyTier: 0,
            hours: 100,
            communityBuffs: {},
            signal: controller.signal,
            runSim,
            measure: () => ({}),
        });
        expect(out.stopped).toBe(true);
    });
});
